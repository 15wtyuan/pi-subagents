import { describe, expect, it } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import type { AgentRecord } from "../src/types.js";
import { SPINNER } from "../src/ui/agent-widget.js";
import { agentRecords, buildRoster, renderFleetBar, statusIcon } from "../src/ui/fleet-roster.js";

const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => `*${s}*` };
const FAKE_SESSION = { subscribe: () => () => {}, messages: [], model: { id: "claude-haiku-4-5" } };

function makeRecord(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "a1",
    name: "brave-otter",
    type: "general-purpose",
    description: "do things",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    session: FAKE_SESSION as any,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  } as AgentRecord;
}

function fakeManager(agents: AgentRecord[]): AgentManager {
  return { listAgents: () => agents } as unknown as AgentManager;
}

describe("fleet-roster", () => {
  it("includes ended agents (no linger cutoff) and skips session-less queued agents", () => {
    const ended = makeRecord({ id: "e1", status: "completed", completedAt: Date.now() - 60_000 });
    const queuedNoSession = makeRecord({ id: "q1", status: "queued", session: undefined });
    const running = makeRecord({ id: "r1", status: "running" });
    const records = agentRecords(fakeManager([running, queuedNoSession, ended]));
    expect(records.map((r) => r.id).sort()).toEqual(["e1", "r1"]);
  });

  it("sorts by startedAt descending (newest first) and puts main first in the roster", () => {
    const older = makeRecord({ id: "o", startedAt: 1000 });
    const newer = makeRecord({ id: "n", startedAt: 2000 });
    const roster = buildRoster(fakeManager([newer, older]));
    expect(roster[0].kind).toBe("main");
    expect((roster[1] as any).record.id).toBe("n");
  });

  it("statusIcon maps states; closing adds a marker in rows", () => {
    const running = makeRecord({ status: "running" });
    // Running uses the shared braille spinner so it stays distinct from selection `●`.
    expect(statusIcon(running, theme, 0)).toContain(SPINNER[0]);
    expect(statusIcon(running, theme, 3)).toContain(SPINNER[3]);
    expect(statusIcon(running, theme, 0)).not.toContain("●");
    expect(statusIcon(makeRecord({ status: "completed" }), theme)).toContain("✓");
    expect(statusIcon(makeRecord({ status: "error" }), theme)).toContain("✗");
    const bar = renderFleetBar({
      roster: buildRoster(fakeManager([makeRecord({ closing: true, status: "stopped" })])),
      selectedIndex: 0,
      active: false,
      // Wide enough that the fake `<tag>` markup (counted as visible width by
      // truncateToWidth, unlike real zero-width ANSI) doesn't clip the row.
      width: 200,
      theme,
      activityById: new Map(),
    });
    expect(bar.join("\n")).toContain("brave-otter");
    expect(bar.join("\n")).toContain("closing");
  });

  it("always shows the live session model id for every agent row", () => {
    const bar = renderFleetBar({
      roster: buildRoster(fakeManager([makeRecord({
        session: { ...FAKE_SESSION, model: { id: "claude-sonnet-4-6" } } as any,
      })])),
      selectedIndex: 0,
      active: false,
      width: 200,
      theme,
      activityById: new Map(),
    });
    expect(bar.join("\n")).toContain("claude-sonnet-4-6");
  });

  it("does not show a model entry when the session has no model selected yet", () => {
    const bar = renderFleetBar({
      roster: buildRoster(fakeManager([makeRecord({
        session: { ...FAKE_SESSION, model: undefined } as any,
      })])),
      selectedIndex: 0,
      active: false,
      width: 200,
      theme,
      activityById: new Map(),
    });
    expect(bar.join("\n")).not.toContain("claude-haiku");
    expect(bar.join("\n")).not.toContain("haiku");
  });
});
