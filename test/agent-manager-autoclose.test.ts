import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;
const mockSession = () => ({ dispose: vi.fn(), abort: vi.fn() }) as any;

const resolvedRun = () =>
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "done",
    session: mockSession(),
    aborted: false,
    steered: false,
  });

describe("AgentManager — auto_close", () => {
  let manager: AgentManager;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    manager?.dispose();
  });

  it("default (autoClose omitted): record lingers after completion, then cleanup removes it after the delay", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", {
      description: "t",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    // Within the linger window: record is still present (get_subagent_result works).
    vi.advanceTimersByTime(9 * 60_000);
    expect(manager.getRecord(id)).toBeDefined();

    // Past the linger window: cleanup sweeps it.
    vi.advanceTimersByTime(2 * 60_000);
    expect(manager.getRecord(id)).toBeUndefined();
  });

  it("autoClose: false: record is kept indefinitely past the delay (no auto-cleanup)", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", {
      description: "t",
      isBackground: true,
      autoClose: false,
    });
    await manager.getRecord(id)!.promise;

    // Well past the delay — record stays because autoClose is false.
    vi.advanceTimersByTime(30 * 60_000);
    expect(manager.getRecord(id)).toBeDefined();
  });

  it("autoClose default: a viewed agent is NOT swept while still open — only after the view leaves", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", {
      description: "t",
      isBackground: true,
    });
    // User is viewing the agent while it runs.
    manager.setViewingAgent(id);
    await manager.getRecord(id)!.promise;

    // Completion does not mark closing — it lingers like any auto_close agent.
    expect(manager.getRecord(id)!.closing).toBeFalsy();
    expect(manager.getRecord(id)).toBeDefined();

    // Past the linger window while STILL viewing: sweeper must NOT dispose under the TUI.
    vi.advanceTimersByTime(12 * 60_000);
    expect(manager.getRecord(id)).toBeDefined();

    // User leaves the view — next sweep can finalize (linger already elapsed).
    manager.setViewingAgent(undefined);
    vi.advanceTimersByTime(60_000); // one sweeper tick
    expect(manager.getRecord(id)).toBeUndefined();
  });
});
