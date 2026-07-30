/**
 * fleet-roster.ts — Shared roster model + fleet bar rendering.
 *
 * Used by both the below-editor FleetList (main TUI) and the fleet bar
 * embedded in SessionView. Roster: `main` first, then every alive agent
 * that has a session (running, queued-and-started, ended, closing),
 * newest-launched first. Closed agents are removed from the manager and
 * therefore simply absent.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentManager } from "../agent-manager.js";
import type { AgentRecord } from "../types.js";
import { getLifetimeTotal } from "../usage.js";
import { type AgentActivity, getDisplayName, SPINNER, type Theme } from "./agent-widget.js";

export type FleetEntry = { kind: "main" } | { kind: "agent"; record: AgentRecord };

/** Max agent rows shown at once; extras collapse into "↑/↓ N more" indicators. */
export const MAX_AGENT_ROWS = 5;

/** Alive, viewable agents (have a session), newest-launched first. */
export function agentRecords(manager: AgentManager): AgentRecord[] {
  return manager
    .listAgents()
    .filter(a => a.session)
    .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
}

export function buildRoster(manager: AgentManager): FleetEntry[] {
  return [{ kind: "main" }, ...agentRecords(manager).map(record => ({ kind: "agent" as const, record }))];
}

/**
 * Status glyph for a roster row. Running agents use the shared braille spinner
 * (same frames as the above-editor widget) so they stay distinct from the
 * selection marker `●` / `○` that precedes them.
 *
 * `spinnerFrame` locks the animation phase when the caller ticks it; omitted,
 * the frame is derived from wall clock so a single passive render still moves.
 */
export function statusIcon(record: AgentRecord, theme: Theme, spinnerFrame?: number): string {
  if (record.closing) return theme.fg("warning", "◍");
  switch (record.status) {
    case "running": {
      const frame = spinnerFrame ?? Math.floor(Date.now() / 80);
      return theme.fg("accent", SPINNER[frame % SPINNER.length]);
    }
    case "queued": return theme.fg("dim", "○");
    case "completed": return theme.fg("success", "✓");
    case "steered": return theme.fg("warning", "✓");
    case "error": return theme.fg("error", "✗");
    case "stopped":
    case "aborted": return theme.fg("dim", "■");
    default: return theme.fg("dim", "○");
  }
}

/** `11s` — integer seconds, no decimal/suffix (matches Claude Code). */
export function formatFleetElapsed(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

/** `↓ 13.1k tokens` — down-arrow prefix, compact magnitude, plural "tokens". */
export function formatFleetTokens(count: number): string {
  let compact: string;
  if (count >= 1_000_000) compact = `${(count / 1_000_000).toFixed(1)}M`;
  else if (count >= 1_000) compact = `${(count / 1_000).toFixed(1)}k`;
  else compact = `${count}`;
  return `↓ ${compact} tokens`;
}

/** Place `right` flush to `width`, truncating `left` first so the stats survive. */
function rightAlign(left: string, right: string, width: number): string {
  const rightW = visibleWidth(right);
  const maxLeft = Math.max(0, width - rightW - 1);
  const leftClamped = truncateToWidth(left, maxLeft);
  const gap = Math.max(1, width - visibleWidth(leftClamped) - rightW);
  return truncateToWidth(leftClamped + " ".repeat(gap) + right, width);
}

export interface FleetBarOptions {
  roster: FleetEntry[];
  selectedIndex: number;
  /** Whether arrow-key navigation is active (controls the hint line). */
  active: boolean;
  width: number;
  theme: Theme;
  activityById: Map<string, AgentActivity>;
  /** Override the auto-generated hint line (shown by SessionView). */
  hint?: string;
  /** Shared spinner phase for all running-agent status glyphs. */
  spinnerFrame?: number;
}

/** Render the shared fleet bar rows (hint + main + windowed agent rows). */
export function renderFleetBar(opts: FleetBarOptions): string[] {
  const { roster, active, width, theme, activityById } = opts;
  const agents = roster.slice(1).filter((e): e is Extract<FleetEntry, { kind: "agent" }> => e.kind === "agent");
  const sel = Math.min(opts.selectedIndex, agents.length);
  const spinnerFrame = opts.spinnerFrame ?? Math.floor(Date.now() / 80);

  const hint = opts.hint ?? (active
    ? "↑↓ select · enter switch · esc back"
    : "esc interrupt · ←/↓ agents");
  const content: string[] = [];
  content.push(truncateToWidth("  " + theme.fg("dim", hint), width));
  content.push("");
  content.push(truncateToWidth(`  ${bullet(0, sel, theme)} main`, width));

  const visible = Math.min(MAX_AGENT_ROWS, agents.length);
  const selAgent = Math.max(0, sel - 1);
  const start = selAgent < visible ? 0 : selAgent - visible + 1;
  const hiddenBelow = agents.length - (start + visible);

  if (start > 0) content.push(rightAlign("", theme.fg("dim", `↑ ${start} more`), width));
  for (let a = start; a < start + visible; a++) {
    content.push(renderAgentRow(a + 1, sel, agents[a].record, width, theme, activityById, spinnerFrame));
  }
  if (hiddenBelow > 0) content.push(rightAlign("", theme.fg("dim", `↓ ${hiddenBelow} more`), width));

  // Total agent count when multiple are present.
  if (agents.length > 1) {
    const shown = Math.min(MAX_AGENT_ROWS, agents.length);
    content.push(truncateToWidth("  " + theme.fg("dim", `${agents.length} agents (${shown} shown)`), width));
  }

  if (!active) return content;

  // Active nav: wrap the block in a border so the focus region is unmistakable.
  const w = Math.max(4, width);
  const innerW = Math.max(1, w - 4);
  const framed: string[] = [];
  framed.push(theme.fg("dim", "┌" + "─".repeat(w - 2) + "┐"));
  for (const line of content) {
    const inner = truncateToWidth(line, innerW);
    // Pad to innerW so the right border stays at a fixed column regardless of content length.
    const padded = inner + " ".repeat(Math.max(0, innerW - visibleWidth(inner)));
    // Same dim theme as top/bottom — bare unicode bars render white/default fg.
    framed.push(theme.fg("dim", "│ ") + padded + theme.fg("dim", " │"));
  }
  framed.push(theme.fg("dim", "└" + "─".repeat(w - 2) + "┘"));
  return framed;
}

function bullet(rosterIndex: number, sel: number, theme: Theme): string {
  return rosterIndex === sel ? theme.fg("accent", "●") : theme.fg("dim", "○");
}

function renderAgentRow(
  rosterIndex: number,
  sel: number,
  record: AgentRecord,
  width: number,
  theme: Theme,
  activityById: Map<string, AgentActivity>,
  spinnerFrame: number,
): string {
  const closingTag = record.closing ? theme.fg("warning", " · closing") : "";
  const left =
    `  ${bullet(rosterIndex, sel, theme)} ${statusIcon(record, theme, spinnerFrame)} ${theme.fg("muted", record.name)}` +
    `  ${record.description}${closingTag}  ${theme.fg("dim", `(${getDisplayName(record.type)})`)}`;
  const tokens = getLifetimeTotal(activityById.get(record.id)?.lifetimeUsage ?? record.lifetimeUsage);
  const elapsedMs = (record.completedAt ?? Date.now()) - record.startedAt;
  // Always show the agent's live model id (read from the session, not a spawn-time
  // snapshot, so mid-session model changes are reflected). Leads the stats —
  // same position as the Agent tool-result render.
  const stats = [formatFleetElapsed(elapsedMs), formatFleetTokens(tokens)];
  const modelId = record.session?.model?.id;
  if (modelId) stats.unshift(modelId);
  const right = theme.fg("dim", stats.join(" · "));
  return rightAlign(left, right, width);
}
