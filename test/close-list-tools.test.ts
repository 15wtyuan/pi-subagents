import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/agent-runner.js")>();
  return { ...original, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));

import { runAgent, SUBAGENT_TOOL_NAMES } from "../src/agent-runner.js";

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

describe("close/list tools plumbing", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("tool names include list_subagents and close_subagent", () => {
    expect(SUBAGENT_TOOL_NAMES.LIST).toBe("list_subagents");
    expect(SUBAGENT_TOOL_NAMES.CLOSE).toBe("close_subagent");
  });

  it("manager.close returns per-agent outcomes used by the close tool output", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;
    const name = manager.getRecord(id)!.name;

    const outcomes = manager.close([name, "ghost"]);
    expect(outcomes[0]).toMatchObject({ id, name, result: "closed" });
    expect(outcomes[1]).toMatchObject({ result: "not_found" });
  });

  it("resolve() powers name-based lookup for get_result/steer/resume paths", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "t", { description: "t", isBackground: true });
    await manager.getRecord(id)!.promise;
    const name = manager.getRecord(id)!.name;
    expect(manager.resolve(name)!.id).toBe(id);
  });
});
