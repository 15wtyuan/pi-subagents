import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import type { AgentRecord } from "../src/types.js";
import { SessionView } from "../src/ui/session-view.js";

beforeAll(() => initTheme());

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ESC = "\x1b";
const ENTER = "\r";

function mockSession(messages: any[] = []) {
  const listeners = new Set<(e: any) => void>();
  return {
    messages,
    subscribe: vi.fn((l: (e: any) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }),
    followUp: vi.fn(() => Promise.resolve()),
    abort: vi.fn(),
    dispose: vi.fn(),
    getToolDefinition: () => undefined,
  };
}

function makeRecord(session: any, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "a1",
    name: "brave-otter",
    type: "general-purpose",
    description: "do things",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    session: session as any,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  } as AgentRecord;
}

function makeManager(records: AgentRecord[]) {
  return {
    listAgents: () => records,
    getRecord: (id: string) => records.find((r) => r.id === id),
    resolve: (x: string) => records.find((r) => r.id === x || r.name === x),
    abort: vi.fn(() => true),
    resume: vi.fn(async (id: string, _text: string, _signal: AbortSignal) => records.find((r) => r.id === id)),
    setViewingAgent: vi.fn(),
    confirmClose: vi.fn(() => true),
  } as unknown as AgentManager;
}

function makeView(records: AgentRecord[], current = records[0]) {
  const tui = { requestRender: vi.fn(), terminal: { columns: 100, rows: 40 } } as any;
  const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any;
  const keybindings = { matches: () => false } as any;
  const manager = makeManager(records);
  const done = vi.fn();
  const view = new SessionView(tui, theme, keybindings, manager, new Map(), current, () => undefined, done);
  return { view, manager, done, tui };
}

describe("SessionView", () => {
  it("routes submit to followUp while the agent is running", () => {
    const session = mockSession([]);
    const { view } = makeView([makeRecord(session, { status: "running" })]);
    view.submitText("keep going");
    expect(session.followUp).toHaveBeenCalledWith("keep going");
  });

  it("routes submit to pendingSteers while queued", () => {
    const record = makeRecord(mockSession([]), { status: "queued" });
    const { view } = makeView([record]);
    view.submitText("queued msg");
    expect(record.pendingSteers).toEqual(["queued msg"]);
  });

  it("routes submit to manager.resume when ended", () => {
    const record = makeRecord(mockSession([]), { status: "completed" });
    const { view, manager } = makeView([record]);
    view.submitText("wake up");
    expect(manager.resume).toHaveBeenCalledWith(record.id, "wake up", expect.any(AbortSignal));
  });

  it("Esc while running aborts the original run via manager.abort", () => {
    const record = makeRecord(mockSession([]), { status: "running" });
    const { view, manager } = makeView([record]);
    view.handleInput(ESC);
    expect(manager.abort).toHaveBeenCalledWith(record.id);
  });

  it("↓ at empty editor activates fleet nav; Enter on main closes the view", () => {
    const record = makeRecord(mockSession([]));
    const { view, done } = makeView([record]);
    view.handleInput(DOWN); // activate nav (editor empty)
    view.handleInput(UP); // selection to main (index 0)
    view.handleInput(ENTER);
    expect(done).toHaveBeenCalled();
  });

  it("↓ at the last line of a non-empty editor activates fleet nav (overflow gesture)", () => {
    const record = makeRecord(mockSession([]));
    const { view } = makeView([record]);
    // Type text and land the cursor on the (single) last line.
    const editor = (view as any).editor;
    editor.setText("hello");
    // ↓ now overflows at the last line → activates nav instead of moving to line end.
    view.handleInput(DOWN);
    expect((view as any).navActive).toBe(true);
  });

  it("switching to another agent rebinds and settles pending-close on the old one", () => {
    const a = makeRecord(mockSession([]), { id: "a", name: "amber-fox", closing: true, status: "stopped" });
    const b = makeRecord(mockSession([]), { id: "b", name: "brave-otter" });
    const { view, manager } = makeView([a, b], a);
    // Drive selection deterministically: roster = [main, a, b], target b.
    (view as any).navActive = true;
    (view as any).selectedIndex = 2;
    view.handleInput(ENTER);
    expect(manager.confirmClose).toHaveBeenCalledWith("a");
    expect(manager.setViewingAgent).toHaveBeenCalledWith("b");
  });

  it("render produces exactly terminal.rows lines, each truncated to width", () => {
    const session = mockSession([{ role: "user", content: "hello" }]);
    const { view } = makeView([makeRecord(session, { status: "completed" })]);
    const lines = view.render(60);
    expect(lines.length).toBe(40);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
  });

  it("dispose finalizes a pending-close agent the user is still viewing", () => {
    const a = makeRecord(mockSession([]), { id: "a", name: "amber-fox", closing: true, status: "stopped" });
    const { view, manager } = makeView([a], a);
    view.dispose();
    expect(manager.confirmClose).toHaveBeenCalledWith("a");
    expect(manager.setViewingAgent).toHaveBeenCalledWith(undefined);
  });

  it("switching away from an in-flight resume turn aborts it", () => {
    const session = mockSession([]);
    const a = makeRecord(session, { id: "a", name: "amber-fox", status: "completed" });
    const b = makeRecord(mockSession([]), { id: "b", name: "brave-otter", status: "completed" });
    const { view, manager } = makeView([a, b], a);

    // Start a resume turn on `a` (ended → resume path sets turnAbort).
    view.submitText("wake a");
    expect(manager.resume).toHaveBeenCalledWith("a", "wake a", expect.any(AbortSignal));

    // Drive a switch to `b` deterministically (roster: main, a, b → index 2).
    (view as any).navActive = true;
    (view as any).selectedIndex = 2;
    view.handleInput("\r"); // Enter → switchToSelected → leaveCurrent(a) should abort a's turn

    // The resume signal passed to manager.resume for `a` should now be aborted.
    const signal = (manager.resume as any).mock.calls[0][2] as AbortSignal;
    expect(signal.aborted).toBe(true);
  });
});
