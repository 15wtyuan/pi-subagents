import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager, type CloseOutcome } from "../src/agent-manager.js";
import type { AgentRecord } from "../src/types.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));

import { resumeAgent, runAgent } from "../src/agent-runner.js";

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

const neverRun = () => vi.mocked(runAgent).mockReturnValue(new Promise(() => {}) as any);

function resultsOf(outcomes: CloseOutcome[]): string[] {
  return outcomes.map((o) => o.result);
}

describe("AgentManager — close lifecycle", () => {
  let manager: AgentManager;
  let closed: { record: AgentRecord; wasPending: boolean }[];

  afterEach(() => {
    manager?.dispose();
  });

  function makeManager() {
    closed = [];
    manager = new AgentManager(undefined, 4, undefined, undefined, (record, wasPending) => {
      closed.push({ record, wasPending });
    });
  }

  it("close an ended agent: disposes session, removes record, emits onClose", async () => {
    makeManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;

    const [outcome] = manager.close([id]);
    expect(outcome.result).toBe("closed");
    expect(outcome.name).toMatch(/^[a-z]+-[a-z]+/);
    expect(manager.getRecord(id)).toBeUndefined();
    expect(closed).toHaveLength(1);
    expect(closed[0].wasPending).toBe(false);
  });

  it("close a queued agent: removed from queue and map", () => {
    makeManager();
    neverRun();
    manager.setMaxConcurrent(1);
    const first = manager.spawn(mockPi, mockCtx, "general-purpose", "1", { description: "1", isBackground: true });
    const second = manager.spawn(mockPi, mockCtx, "general-purpose", "2", { description: "2", isBackground: true });
    expect(manager.getRecord(second)!.status).toBe("queued");

    const [outcome] = manager.close([second]);
    expect(outcome.result).toBe("closed");
    expect(manager.getRecord(second)).toBeUndefined();
    expect(manager.getRecord(first)).toBeDefined();
  });

  it("close a running agent: aborts and finalizes in the completion path without onComplete notification", async () => {
    makeManager();
    let completed = 0;
    manager = new AgentManager(
      () => {
        completed++;
      },
      4,
      undefined,
      undefined,
      (record, wasPending) => {
        closed.push({ record, wasPending });
      },
    );
    let settle!: (v: any) => void;
    vi.mocked(runAgent).mockReturnValue(new Promise((r) => {
      settle = r;
    }) as any);
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });

    const [outcome] = manager.close([id]);
    expect(outcome.result).toBe("closed");

    settle({ responseText: "", session: mockSession(), aborted: false, steered: false });
    await manager.getRecord(id)?.promise?.catch(() => {});

    expect(completed).toBe(0); // no completion notification for closed agents
    expect(manager.getRecord(id)).toBeUndefined();
    expect(closed).toHaveLength(1);
  });

  it("close while user is viewing: pending-close keeps record; confirmClose finalizes", async () => {
    makeManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;

    manager.setViewingAgent(id);
    const [outcome] = manager.close([id]);
    expect(outcome.result).toBe("closing");
    expect(manager.getRecord(id)).toBeDefined();
    expect(manager.getRecord(id)!.closing).toBe(true);

    manager.setViewingAgent(undefined);
    expect(manager.confirmClose(id)).toBe(true);
    expect(manager.getRecord(id)).toBeUndefined();
    expect(closed[0].wasPending).toBe(true);
  });

  it("close is idempotent and reports not_found for unknown ids", async () => {
    makeManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;

    expect(resultsOf(manager.close([id]))).toEqual(["closed"]);
    expect(resultsOf(manager.close([id, "ghost"]))).toEqual(["not_found", "not_found"]);
  });

  it("close accepts names in place of ids", async () => {
    makeManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;
    const name = manager.getRecord(id)!.name;
    expect(resultsOf(manager.close([name]))).toEqual(["closed"]);
  });

  it("close resolves by name", async () => {
    makeManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;
    const name = manager.getRecord(id)!.name;

    manager.setViewingAgent(id);
    const [outcome] = manager.close([name]);
    expect(outcome.result).toBe("closing");
    expect(outcome.id).toBe(id);
  });

  it("resume turn whose signal is already aborted lands on stopped", async () => {
    makeManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;

    // The turn's signal was aborted before the turn settled (Esc during a user turn).
    vi.mocked(resumeAgent).mockResolvedValue({ text: "partial" });
    const controller = new AbortController();
    controller.abort();
    const resumed = await manager.resume(id, "again", controller.signal);
    expect(resumed!.status).toBe("stopped");
    expect(resumed!.result).toBe("partial");
  });

  it("viewed-running agent parks the record until confirmClose after run settles", async () => {
    makeManager();
    let settle!: (v: any) => void;
    vi.mocked(runAgent).mockReturnValue(
      new Promise((r) => {
        settle = r;
      }) as any,
    );
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });

    manager.setViewingAgent(id);
    const [outcome] = manager.close([id]);
    expect(outcome.result).toBe("closing");
    expect(manager.getRecord(id)).toBeDefined();
    expect(manager.getRecord(id)!.closing).toBe(true);

    // settle the run — settleClose sees viewingAgentId matches, parks the record
    settle({ responseText: "", session: mockSession(), aborted: false, steered: false });
    await manager.getRecord(id)?.promise?.catch(() => {});

    expect(manager.getRecord(id)).toBeDefined();
    expect(manager.getRecord(id)!.closing).toBe(true);

    manager.setViewingAgent(undefined);
    expect(manager.confirmClose(id)).toBe(true);
    expect(manager.getRecord(id)).toBeUndefined();
    expect(closed[0].wasPending).toBe(true);
  });

  it("close a running agent with a live session calls session.abort()", () => {
    makeManager();
    neverRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });

    const record = manager.getRecord(id)!;
    record.session = mockSession();

    const [outcome] = manager.close([id]);
    expect(outcome.result).toBe("closed");
    expect((record.session as any).abort).toHaveBeenCalled();
  });
});
