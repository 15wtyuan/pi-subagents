/**
 * session-view.ts — Full-screen subagent session view.
 *
 * An overlay component that mirrors the main TUI: pi-native transcript on
 * top, pi's CustomEditor at the bottom, and the shared fleet bar below it.
 * Selecting an agent in the fleet bar rebinds the view in place (no close/
 * reopen); selecting `main` closes the overlay back to the main TUI.
 *
 * Message routing: running → followUp queue; queued → pendingSteers;
 * ended → resume-style user turn (manager.resume with a per-turn
 * AbortController). Esc interrupts the current run (manager.abort for the
 * original run, turn controller for user turns). Ctrl+D on an empty editor
 * shuts pi down, same as the main TUI.
 */

import { CustomEditor, getSelectListTheme, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type EditorTheme,
  isKeyRelease,
  Key,
  matchesKey,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type { AgentManager } from "../agent-manager.js";
import type { AgentRecord } from "../types.js";
import { getLifetimeTotal, getSessionContextPercent } from "../usage.js";
import { type AgentActivity, formatDuration, formatTokens, getDisplayName, type Theme } from "./agent-widget.js";
import { buildRoster, type FleetEntry, renderFleetBar, statusIcon } from "./fleet-roster.js";
import { SubagentTranscript } from "./transcript.js";

const HEADER_LINES = 2;

export interface SessionViewUI {
  custom<T>(
    factory: (
      tui: TUI,
      theme: Theme,
      keybindings: KeybindingsManager,
      done: (result: T) => void,
    ) => Component & { dispose?(): void },
    options?: { overlay?: boolean; overlayOptions?: unknown },
  ): Promise<T>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface SessionViewDeps {
  ui: SessionViewUI;
  manager: AgentManager;
  agentActivity: Map<string, AgentActivity>;
  record: AgentRecord;
  /** Pi context for shutdown (Ctrl+D). Undefined-safe. */
  getCtx(): { shutdown(): void } | undefined;
}

/** Open the full-screen session view as an overlay. Resolves when the user returns to main. */
export function openSessionView(deps: SessionViewDeps): Promise<void> {
  return deps.ui
    .custom<undefined>(
      (tui, theme, keybindings, done) =>
        new SessionView(
          tui,
          theme,
          keybindings,
          deps.manager,
          deps.agentActivity,
          deps.record,
          deps.getCtx,
          done,
        ),
      { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
    )
    .then(() => undefined);
}

export class SessionView implements Component {
  private transcript: SubagentTranscript;
  private editor: CustomEditor;
  private current: AgentRecord;
  private navActive = false;
  private selectedIndex = 0;
  private turnAbort: AbortController | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private tui: TUI,
    private theme: Theme,
    keybindings: KeybindingsManager,
    private manager: AgentManager,
    private agentActivity: Map<string, AgentActivity>,
    initial: AgentRecord,
    private getCtx: () => { shutdown(): void } | undefined,
    private done: (result: undefined) => void,
  ) {
    this.current = initial;
    this.transcript = new SubagentTranscript(tui, this.cwdOf(), theme);

    const editorTheme: EditorTheme = {
      borderColor: (text: string) => theme.fg("borderMuted", text),
      selectList: getSelectListTheme(),
    };
    this.editor = new CustomEditor(tui, editorTheme, keybindings, {});
    this.editor.focused = true;
    this.editor.onSubmit = (text: string) => this.submitText(text);
    this.editor.onEscape = () => this.interrupt();
    this.editor.onCtrlD = () => {
      if (this.editor.getText().trim() === "") this.getCtx()?.shutdown();
    };

    this.bindCurrent(initial);
    this.tickTimer = setInterval(() => this.tui.requestRender(), 200);
    // Clear the terminal scrollback on entry. The overlay only covers rows it
    // renders; main-TUI content already scrolled into history stays readable
    // above the overlay otherwise (#x2192: scrolling up reveals the main chat).
    (this.tui.terminal as { write?: (s: string) => void })?.write?.("\x1b[3J");
  }

  dispose(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.abortTurn();
    this.transcript.unbind();
    this.manager.setViewingAgent(undefined);
    if (this.current.closing) this.manager.confirmClose(this.current.id);
  }

  // ---- Session binding ----

  /**
   * AgentSession exposes no public `cwd` field (only a private `_cwd`), so we
   * fall back to the process cwd — subagents share the main session's cwd in
   * the overwhelming majority of cases.
   */
  private cwdOf(): string {
    return process.cwd();
  }

  private bindCurrent(record: AgentRecord): void {
    this.current = record;
    this.manager.setViewingAgent(record.id);
    this.transcript.bind(record);
    this.selectedIndex = Math.max(
      0,
      this.rosterEntries().findIndex((e) => e.kind === "agent" && e.record.id === record.id),
    );
    this.tui.requestRender();
  }

  private leaveCurrent(next: (() => void) | undefined): void {
    const leaving = this.current;
    this.abortTurn();
    this.transcript.unbind();
    if (leaving.closing) this.manager.confirmClose(leaving.id);
    if (next) next();
  }

  private rosterEntries(): FleetEntry[] {
    return buildRoster(this.manager);
  }

  // ---- Input ----

  /** Cursor on the editor's last logical line (approximates `isOnLastVisualLine`, which is private). */
  private isCursorOnLastLine(): boolean {
    const lines = this.editor.getLines();
    return this.editor.getCursor().line >= lines.length - 1;
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    if (this.navActive) {
      if (matchesKey(data, "escape")) {
        this.navActive = false;
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "up")) {
        this.selectedIndex = Math.max(0, this.selectedIndex - 1);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "down")) {
        this.selectedIndex = Math.min(this.rosterEntries().length - 1, this.selectedIndex + 1);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        this.switchToSelected();
        return;
      }
      // Any other key exits nav and flows to the editor.
      this.navActive = false;
    }

    // Activate nav: ↓ or ← at an empty editor (mirrors the main FleetList).
    if ((matchesKey(data, "down") || matchesKey(data, "left")) && this.editor.getText() === "") {
      this.navActive = true;
      this.tui.requestRender();
      return;
    }
    // Activate nav: ↓ at the last line of a non-empty editor (mirrors the
    // main editor's end-of-buffer overflow — pi's Editor would otherwise
    // swallow the key as moveToLineEnd, never yielding to the fleet bar).
    if (
      matchesKey(data, "down") &&
      this.editor.getText() !== "" &&
      this.isCursorOnLastLine() &&
      !this.editor.isShowingAutocomplete()
    ) {
      this.navActive = true;
      this.tui.requestRender();
      return;
    }

    // Esc interrupts the current run. Handled here (not just via the editor's
    // keybinding-driven onEscape) so interruption works regardless of the
    // user's app.interrupt binding. When autocomplete is open, let the editor
    // consume Esc to dismiss the popup instead.
    if (matchesKey(data, "escape") && !this.editor.isShowingAutocomplete()) {
      this.interrupt();
      return;
    }

    if (matchesKey(data, "pageUp")) {
      this.transcript.scrollPages(-1);
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.transcript.scrollPages(1);
      return;
    }
    if (matchesKey(data, "shift+up")) {
      this.transcript.scrollLines(-1);
      return;
    }
    if (matchesKey(data, "shift+down")) {
      this.transcript.scrollLines(1);
      return;
    }

    this.editor.handleInput(data);
  }

  private switchToSelected(): void {
    const entry = this.rosterEntries()[this.selectedIndex];
    this.navActive = false;
    if (!entry || entry.kind === "main") {
      this.leaveCurrent(undefined);
      this.done(undefined);
      return;
    }
    const next = entry.record;
    if (next.id === this.current.id) {
      this.tui.requestRender();
      return;
    }
    this.leaveCurrent(() => this.bindCurrent(next));
  }

  // ---- Messaging ----

  /** Public for tests; also the editor's onSubmit. */
  submitText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const record = this.current;
    this.editor.setText("");

    if (record.status === "running") {
      void record.session?.followUp(trimmed).catch(() => {});
    } else if (record.status === "queued") {
      record.pendingSteers ??= [];
      record.pendingSteers.push(trimmed);
    } else {
      // Ended → resume-style user turn with our own abort channel.
      this.turnAbort = new AbortController();
      const controller = this.turnAbort;
      void this.manager.resume(record.id, trimmed, controller.signal).then(() => {
        if (this.turnAbort === controller) this.turnAbort = undefined;
        this.tui.requestRender();
      }).catch(() => {
        if (this.turnAbort === controller) this.turnAbort = undefined;
        this.tui.requestRender();
      });
    }
    this.tui.requestRender();
  }

  /** Abort and clear the in-flight resume turn, if any. */
  private abortTurn(): void {
    if (this.turnAbort) {
      this.turnAbort.abort();
      this.turnAbort = undefined;
    }
  }

  private interrupt(): void {
    if (this.turnAbort) {
      this.abortTurn();
      return;
    }
    const record = this.current;
    if (record.status === "running" || record.status === "queued") {
      this.manager.abort(record.id);
    }
  }

  // ---- Render ----

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    const editorLines = this.editor.render(width);
    const fleetLines = renderFleetBar({
      roster: this.rosterEntries(),
      selectedIndex: this.selectedIndex,
      active: this.navActive,
      width,
      theme: this.theme,
      activityById: this.agentActivity,
    });
    const viewportHeight = Math.max(1, rows - HEADER_LINES - editorLines.length - fleetLines.length);

    const lines: string[] = [];
    lines.push(...this.renderHeader(width));
    lines.push(...this.transcript.render(width, viewportHeight));
    lines.push(...editorLines);
    lines.push(...fleetLines);

    // Cover the full screen so the main TUI never shows through.
    while (lines.length < rows) lines.push("");
    return lines.slice(0, rows).map((l) => truncateToWidth(l, width));
  }

  invalidate(): void {
    /* components manage their own caches */
  }

  private renderHeader(width: number): string[] {
    const record = this.current;
    const theme = this.theme;
    const icon = statusIcon(record, theme);
    const closing = record.closing ? theme.fg("warning", " · closing — will close when you leave") : "";
    const line1 = truncateToWidth(
      ` ${icon} ${theme.bold(record.name)} ${theme.fg("dim", `(${getDisplayName(record.type)})`)} ${theme.fg("dim", "·")} ${record.description}${closing}`,
      width,
    );

    const parts: string[] = [];
    const activity = this.agentActivity.get(record.id);
    if (activity) parts.push(`${activity.turnCount} turns`);
    parts.push(`${record.toolUses} tools`);
    const tokens = getLifetimeTotal(activity?.lifetimeUsage ?? record.lifetimeUsage);
    if (tokens > 0) parts.push(formatTokens(tokens));
    const percent = getSessionContextPercent(activity?.session ?? this.current.session);
    if (percent !== null) parts.push(`ctx ${Math.round(percent)}%`);
    parts.push(formatDuration(record.startedAt, record.completedAt));
    const queued = this.transcript.pendingFollowUp + this.transcript.pendingSteering;
    if (queued > 0) parts.push(theme.fg("dim", `${queued} queued`));
    const line2 = truncateToWidth(` ${theme.fg("dim", parts.join(" · "))}`, width);
    return [line1, line2];
  }
}
