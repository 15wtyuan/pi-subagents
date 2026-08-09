/**
 * fleet-list.ts — Claude Code-style "FleetView" list rendered below the editor.
 *
 * Shows `main` + each running/queued subagent as a navigable list. Pressing ↓ (or
 * ←) at an empty prompt activates the list; ↑/↓ move the selection (filled ● marker),
 * Enter switches the main TUI to the selected agent (or back to main) without leaving
 * nav focus — Esc / ↑ above main / any typing key returns focus to the prompt.
 * Ended agents persist until closed.
 *
 * Mechanics (see plan): the list is a `belowEditor` widget (render-only), and ALL key
 * handling goes through `onTerminalInput` — which fires before the focused editor and
 * can `consume` keys — gated on `getEditorText() === ""` so normal typing is untouched.
 *
 * The roster model + bar rendering live in `fleet-roster.ts` (shared with SessionView).
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Editor, isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";
import type { AgentManager } from "../agent-manager.js";
import type { AgentRecord } from "../types.js";
import { type AgentActivity, type Theme } from "./agent-widget.js";
import { agentRecords, buildRoster, type FleetEntry, renderFleetBar } from "./fleet-roster.js";

// Re-exported for existing test imports (formatters moved to fleet-roster.ts).
export { formatFleetElapsed, formatFleetTokens } from "./fleet-roster.js";

/** Widget key for the below-editor fleet list. */
const FLEET_KEY = "fleet";
/** Re-render cadence so elapsed/token stats and the running spinner tick. */
const TICK_MS = 200;

/** Minimal UI surface the FleetView needs from `ctx.ui` (structural subset). */
export type FleetUICtx = {
  setWidget(
    key: string,
    content: undefined | ((tui: any, theme: Theme) => { render(width: number): string[]; invalidate(): void; dispose?(): void }),
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
  onTerminalInput(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
  getEditorText(): string;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  /**
   * Point the main TUI's render tree (transcript, footer, editor submit
   * routing, title) at `session`, or pass `undefined` to return to the running
   * session. Optional: missing on older pi until the setRenderedSession patch
   * is applied / merged (present then notifies and no-ops).
   */
  setRenderedSession?(session: AgentSession | undefined): Promise<void>;
};

export class FleetList {
  private ui: FleetUICtx | undefined;
  private tui: any | undefined;
  private inputUnsub: (() => void) | undefined;
  private widgetRegistered = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  private enabled = true;
  /** Whether arrow keys currently navigate the list (vs. flow to the editor). */
  private active = false;
  /** 0 = `main`, 1..N = subagents. */
  private selectedIndex = 0;
  /** Id of the agent currently presented in the main TUI (undefined = main session in front). */
  private presentedId: string | undefined;
  /** Shared braille-spinner phase for running-agent status glyphs. Advanced on the tick timer only. */
  private spinnerFrame = 0;
  /**
   * Monotonic token for in-flight setRenderedSession calls. Catch/then handlers
   * only apply side effects when the token still matches — prevents a stale
   * failure from clearing a newer present/restore.
   */
  private presentGen = 0;

  constructor(
    private manager: AgentManager,
    private agentActivity: Map<string, AgentActivity>,
  ) {}

  // ---- Lifecycle ----

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) this.active = false;
    this.update();
  }

  /** Capture the UI context and (re)register the global input handler. */
  setUICtx(ui: FleetUICtx): void {
    if (ui === this.ui) return;
    this.inputUnsub?.();
    this.ui = ui;
    this.widgetRegistered = false;
    this.tui = undefined;
    this.inputUnsub = ui.onTerminalInput(data => this.handleKey(data));
    // Re-register if agents already exist (setUICtx may fire after the first spawn).
    this.update();
  }

  /** Ensure the re-render timer is running (called when an agent spawns). */
  ensureTimer(): void {
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.spinnerFrame++;
        this.update();
      }, TICK_MS);
    }
  }

  /**
   * Called when an agent finishes. The SessionView (if open on it) stays open so
   * the final output remains readable, and the ended row stays listed — just refresh.
   */
  onAgentFinished(_id: string): void {
    this.update();
  }

  dispose(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    this.inputUnsub?.();
    this.inputUnsub = undefined;
    // Return the main TUI to the foreground before we drop the ui handle, and
    // finalize any pending-close on the agent still presented.
    this.restoreToMain();
    if (this.ui && this.widgetRegistered) this.ui.setWidget(FLEET_KEY, undefined);
    this.widgetRegistered = false;
    this.tui = undefined;
    this.active = false;
    this.ui = undefined;
  }

  /** Re-register/refresh the below-editor widget; clears it when no agents remain. */
  update(): void {
    if (!this.ui) return;
    const hasAgents = this.enabled && agentRecords(this.manager).length > 0;
    // Spawn→onSessionCreated window: record is in the map but has no session yet,
    // so agentRecords is empty. Keep the timer alive while any record exists so
    // the first session handoff still triggers a refresh.
    const hasPending = this.enabled && this.manager.listAgents().length > 0;

    if (!hasAgents) {
      if (this.widgetRegistered) {
        this.ui.setWidget(FLEET_KEY, undefined);
        this.widgetRegistered = false;
        this.tui = undefined;
      }
      if (!hasPending) {
        if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
        this.active = false;
        this.selectedIndex = 0;
      } else {
        this.ensureTimer(); // wait for sessions to attach
      }
      return;
    }

    this.clampSelection();
    this.ensureTimer(); // keep stats ticking whenever the list is shown (e.g. after a re-enable)

    // Register once; subsequent ticks/completions only requestRender().
    // setWidget always dispose+remounts the component (pi interactive-mode),
    // so re-calling it on every update thrashes the editor layout and garbles
    // the prompt after subagents finish. Mirror agent-widget's pattern.
    if (!this.widgetRegistered) {
      this.ui.setWidget(FLEET_KEY, (tui, theme) => {
        this.tui = tui;
        return {
          render: (w: number) => this.renderBar(w, theme),
          invalidate: () => { this.widgetRegistered = false; this.tui = undefined; },
        };
      }, { placement: "belowEditor" });
      this.widgetRegistered = true;
    } else {
      this.tui?.requestRender();
    }
  }

  // ---- Roster ----

  private roster(): FleetEntry[] {
    return buildRoster(this.manager);
  }

  private clampSelection(): void {
    const max = this.roster().length - 1;
    if (this.selectedIndex > max) this.selectedIndex = Math.max(0, max);
    if (this.selectedIndex < 0) this.selectedIndex = 0;
  }

  /**
   * Roster index of the agent currently presented in the main TUI — `0` (`main`)
   * when nothing is presented, or when the presented agent has left the roster
   * (closed / main session switched). Drives the inactive bar's `●` so the
   * marker always reflects what the user is actually viewing, never where the
   * nav cursor last wandered.
   */
  private presentedIndex(): number {
    const id = this.presentedId;
    if (id === undefined) return 0;
    const idx = this.roster().findIndex(e => e.kind === "agent" && e.record.id === id);
    return idx === -1 ? 0 : idx;
  }

  // ---- Key handling ----

  /** Returns `{consume:true}` to swallow a key, or undefined to let it through. */
  handleKey(data: string): { consume?: boolean; data?: string } | undefined {
    if (!this.enabled || !this.ui) return undefined;
    // Input listeners receive BOTH key-press and key-release (the kitty protocol
    // emits both, and matchesKey matches either) — act on press only, or every
    // tap would move/fire twice. Repeats still pass through for held-key nav.
    if (isKeyRelease(data)) return undefined;
    // Input listeners fire BEFORE the focused component, and dialogs
    // (ctx.ui.select/confirm/input, pi's own menus) swap the prompt editor out
    // while getEditorText() still reads the detached — empty — editor. So when
    // anything but the editor owns the keyboard, stay out of its keys (#123).
    if (!this.editorHasFocus()) {
      if (this.active) this.deactivate();
      return undefined;
    }

    // Slash / autocomplete popup owns ↓ while open — don't steal keys for fleet.
    // Uses Editor.isShowingAutocomplete() (public pi-tui API), not text heuristics.
    if (this.editorIsShowingAutocomplete()) {
      if (this.active) this.deactivate();
      return undefined;
    }

    if (!this.active) {
      // Activate: ↓ or ← at an empty prompt moves focus into the list.
      const isActivator = matchesKey(data, "down") || matchesKey(data, "left");
      if (isActivator && agentRecords(this.manager).length > 0 && this.ui.getEditorText() === "") {
        this.active = true;
        // Resume nav at the agent the main TUI is presenting (or `main`) so
        // re-entering the list after viewing a subagent starts there, not back
        // at the top — matching what the inactive marker already shows.
        this.selectedIndex = this.presentedIndex();
        this.update();
        return { consume: true };
      }
      // Activate: ↓ at the last line of a non-empty prompt — the same overflow
      // gesture pi's main editor uses to yield to the fleet list. Without this,
      // a ↓ at the end of a typed-but-unsubmitted prompt is swallowed by the
      // editor (moveToLineEnd) and never reaches the list.
      if (
        matchesKey(data, "down") &&
        agentRecords(this.manager).length > 0 &&
        this.ui.getEditorText() !== "" &&
        this.isEditorCursorOnLastLine()
      ) {
        this.active = true;
        this.selectedIndex = this.presentedIndex();
        this.update();
        return { consume: true };
      }
      return undefined;
    }

    // Active — arrows navigate, Enter opens, Esc / Up-past-top exits.
    if (matchesKey(data, "down")) {
      const max = this.roster().length - 1;
      this.selectedIndex = Math.min(max, this.selectedIndex + 1);
      this.update();
      return { consume: true };
    }
    if (matchesKey(data, "up")) {
      if (this.selectedIndex === 0) { this.deactivate(); return { consume: true }; }
      this.selectedIndex -= 1;
      this.update();
      return { consume: true };
    }
    if (matchesKey(data, "escape")) { this.deactivate(); return { consume: true }; }
    if (matchesKey(data, Key.enter)) { this.openSelected(); return { consume: true }; }

    // Any other key cancels navigation and flows to the editor.
    this.deactivate();
    return undefined;
  }

  /**
   * True when pi's prompt editor owns the keyboard. pi's editor is an `Editor`
   * subclass (CustomEditor) while every dialog/selector is not, and the loader
   * aliases pi-tui to pi's own copy, so `instanceof` is a reliable identity
   * check. `focusedComponent` is TUI-private (no public accessor), hence the
   * best-effort peek: unknowable focus (no tui seen yet, nothing focused)
   * counts as the editor so activation keeps working.
   */
  private editorHasFocus(): boolean {
    const focused = (this.tui as { focusedComponent?: unknown } | undefined)?.focusedComponent;
    return focused == null || focused instanceof Editor;
  }

  /** True when the prompt editor is showing an autocomplete / slash popup. */
  private editorIsShowingAutocomplete(): boolean {
    const focused = (this.tui as { focusedComponent?: unknown } | undefined)?.focusedComponent;
    return focused instanceof Editor && focused.isShowingAutocomplete();
  }

  /**
   * Cursor on the focused editor's last logical line — approximates pi's private
   * `isOnLastVisualLine()` via the public `getCursor()`/`getLines()` API. Used to
   * let ↓ at the end of a non-empty prompt overflow into the fleet list, the
   * same gesture that activates nav at an empty prompt.
   */
  private isEditorCursorOnLastLine(): boolean {
    const focused = (this.tui as { focusedComponent?: unknown } | undefined)?.focusedComponent;
    if (!(focused instanceof Editor)) return false;
    const lines = focused.getLines();
    return focused.getCursor().line >= lines.length - 1;
  }

  private deactivate(): void {
    // The inactive highlight tracks `presentedId` (see renderBar), not the nav
    // cursor, so there is nothing to preserve here — activation re-syncs the
    // cursor to the presented agent anyway.
    this.active = false;
    this.update();
  }

  private openSelected(): void {
    const entry = this.roster()[this.selectedIndex];
    if (!this.ui) return;

    // Switch the rendered session only — keep nav active so the user can keep
    // arrowing between agents without re-entering the list. Esc / ↑-past-main /
    // any typing key still drops focus back to the prompt.
    if (!entry || entry.kind === "main") {
      this.restoreToMain();
      return;
    }

    const record = entry.record;
    if (!record.session) {
      this.ui.notify(`Agent is ${record.status} — no session available.`, "info");
      return;
    }

    // Already presenting this agent — nothing to switch; stay in nav.
    if (this.presentedId === record.id) return;

    this.presentTo(record);
  }

  /**
   * Present a subagent session in the main TUI. Auto-restores any prior
   * presentation first (pi restores internally too, but we must run OUR
   * confirmClose for the agent being left).
   */
  private presentTo(record: AgentRecord): void {
    if (!this.ui || !record.session) return;
    const setRendered = this.ui.setRenderedSession?.bind(this.ui);
    if (!setRendered) {
      this.ui.notify("setRenderedSession is unavailable on this pi — update pi or apply the setRenderedSession patch.", "warning");
      return;
    }
    this.settleLeaving();
    const gen = ++this.presentGen;
    const id = record.id;
    this.presentedId = id;
    this.manager.setViewingAgent(id);
    void setRendered(record.session).catch(() => {
      // Present failed — roll back only if we still own the presentation slot.
      if (this.presentGen !== gen || this.presentedId !== id) return;
      this.presentedId = undefined;
      this.manager.setViewingAgent(undefined);
      this.update();
    });
    this.update();
  }

  /** Return the main TUI to the foreground. Idempotent. */
  private restoreToMain(): void {
    if (!this.ui) return;
    if (this.presentedId === undefined) return; // already on main — nothing to reconcile
    this.settleLeaving();
    const gen = ++this.presentGen;
    this.presentedId = undefined;
    this.manager.setViewingAgent(undefined);
    const setRendered = this.ui.setRenderedSession?.bind(this.ui);
    if (setRendered) {
      void setRendered(undefined).catch(() => {
        // Ignore stale restore failures — gen already advanced past this call.
        void gen;
      });
    }
    this.update();
  }

  /**
   * Finalize the currently-presented agent's pending-close, if it is closing.
   * Mirrors the old SessionView.leaveCurrent/dispose confirmClose trigger.
   */
  private settleLeaving(): void {
    if (this.presentedId === undefined) return;
    const leaving = this.manager.getRecord(this.presentedId);
    if (leaving?.closing) this.manager.confirmClose(leaving.id);
  }

  /**
   * Present an agent programmatically (from the `/agents → Running agents`
   * menu). Routes through the same state machine so `presentedId` stays in sync.
   */
  presentAgent(record: AgentRecord): void {
    if (!this.ui) return;
    if (record.status === "queued" || !record.session) {
      this.ui.notify(`Agent is ${record.status} — no session available.`, "info");
      return;
    }
    this.presentTo(record);
  }

  /**
   * If `id` is the agent currently presented, return the main TUI to the
   * foreground. Called when a record is removed so the view never dangles on a
   * disposed session.
   */
  restoreIfPresenting(id: string): void {
    if (this.presentedId === id) this.restoreToMain();
  }

  /**
   * Called when the MAIN session is replaced (/new, /resume, /fork, /reload).
   * pi auto-restores the main render tree itself, so we only reconcile our own
   * state: finalize any pending-close and drop the presentation marker. Does
   * NOT call restoreMainSession (pi already did).
   */
  onMainSessionSwitched(): void {
    this.settleLeaving();
    this.presentedId = undefined;
    this.manager.setViewingAgent(undefined);
    this.update();
  }

  // ---- Rendering ----

  private renderBar(width: number, theme: Theme): string[] {
    return renderFleetBar({
      roster: this.roster(),
      // While inactive the marker tracks the session the user is actually
      // viewing (presentedId), not the nav cursor — so the ● stays on the
      // subagent they switched to even after arrowing away and leaving nav.
      // Active nav still uses the live cursor.
      selectedIndex: this.active ? this.selectedIndex : this.presentedIndex(),
      active: this.active,
      width,
      theme,
      activityById: this.agentActivity,
      spinnerFrame: this.spinnerFrame,
    });
  }
}
