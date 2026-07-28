/**
 * clear-completed-wiring.test.ts — reproduces issue #108 end-to-end through the
 * REAL session lifecycle handlers + the REAL get_subagent_result tool.
 *
 * Bug: a background agent that has COMPLETED but whose result the LLM hasn't read
 * yet (resultConsumed=false) was wiped by clearCompleted() on session_start /
 * session_before_switch, so the next get_subagent_result returned "Agent not
 * found". The fix makes both handlers call clearCompleted(true), preserving
 * unread records (they persist until explicitly closed).
 *
 * These tests exercise the wiring, not the manager method in isolation: spawn a
 * real background agent, let it complete, fire the real session event, then read
 * it back through the real tool — the exact path the reporter hit.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const managerInstances: any[] = [];

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../src/agent-manager.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-manager.js")>("../src/agent-manager.js");
  return {
    ...actual,
    AgentManager: class extends actual.AgentManager {
      constructor(...args: any[]) {
        super(...args);
        managerInstances.push(this);
      }
    },
  };
});

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";

function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>(); // pi.on(...) — session_start, session_before_switch, session_shutdown
  const events = new Map<string, any>(); // pi.events.on(...) — subagents:rpc:*, etc.
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn(),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: {
      emit: vi.fn(),
      on: vi.fn((event: string, handler: any) => {
        events.set(event, handler);
        return vi.fn();
      }),
    },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  return { pi, tools, lifecycle, events };
}

function ctx(modelRegistry: any = { find: vi.fn(), getAvailable: vi.fn(() => []) }) {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd: process.cwd(),
    model: undefined,
    modelRegistry,
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

const textOf = (r: any): string => r.content[0].text;
// Let runAgent's resolved .then() chain settle so the record reaches "completed".
const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

// Spawn a real background agent and drive it to status "completed" with
// resultConsumed=false (only get_subagent_result sets that flag for background).
async function spawnCompletedBackgroundAgent(tools: Map<string, any>, registry?: any): Promise<string> {
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "THE-RESULT-PAYLOAD",
    session: { dispose: vi.fn() } as any,
    aborted: false,
    steered: false,
  });
  const spawn = await tools.get("Agent").execute(
    "tc-spawn",
    { prompt: "go", description: "Review monero_en.rs in depth", subagent_type: "general-purpose", run_in_background: true },
    undefined,
    undefined,
    ctx(registry),
  );
  const id = textOf(spawn).match(/Agent ID: (\S+)/)?.[1];
  expect(id, "background spawn should surface an agent id").toBeTruthy();
  await flush();
  return id as string;
}

describe("issue #108: unread completed background agents survive session events", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    // Hermetic cwd + global dir, scheduling off, so session_start doesn't spin a
    // scheduler or touch the dev's filesystem — isolates the clearCompleted path.
    tmpDir = mkdtempSync(join(tmpdir(), "pi-108-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-108-agentdir-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    prevCwd = process.cwd();
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(prevCwd);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome == null) delete process.env.HOME;
    else process.env.HOME = prevHome;
    managerInstances.length = 0;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("session_before_switch (user switches sessions) does NOT wipe the unread result", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnCompletedBackgroundAgent(tools);

    // The exact #108 trigger: a session switch fires before the LLM read the result.
    await lifecycle.get("session_before_switch")?.();

    const res = await tools.get("get_subagent_result").execute("tc-read", { agent_id: id }, undefined, undefined, ctx());
    const out = textOf(res);
    expect(out).not.toContain("Agent not found");
    expect(out).toContain("THE-RESULT-PAYLOAD");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("switches model before resuming an errored agent", async () => {
    const haikuModel = { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" };
    const registry = {
      find: vi.fn((provider: string, modelId: string) => (provider === "anthropic" && modelId === haikuModel.id ? haikuModel : undefined)),
      getAvailable: vi.fn(() => [haikuModel]),
    };
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnCompletedBackgroundAgent(tools, registry);
    const session = { dispose: vi.fn(), setModel: vi.fn() };
    const record = (await tools.get("get_subagent_result").execute("tc-read", { agent_id: id }, undefined, undefined, ctx(registry)));
    expect(textOf(record)).toContain("THE-RESULT-PAYLOAD");

    // Replace the completed session with one that exposes Pi's public model API.
    // The next resume must use it before starting the resumed turn.
    const manager = managerInstances[managerInstances.length - 1];
    const agent = manager.resolve(id);
    agent.session = session as any;

    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed on new model" });
    const result = await tools.get("Agent").execute(
      "tc-resume-model",
      {
        prompt: "continue",
        description: "continue",
        subagent_type: "general-purpose",
        resume: id,
        model: "anthropic/claude-haiku-4-5",
        max_turns: 12,
      },
      undefined,
      undefined,
      ctx(registry),
    );

    expect(session.setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", id: "claude-haiku-4-5" }));
    expect(resumeAgent).toHaveBeenCalledWith(session, "continue", expect.objectContaining({ maxTurns: 12 }));
    expect(textOf(result)).toContain("resumed on new model");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("session_start (/resume) does NOT wipe the unread result", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnCompletedBackgroundAgent(tools);

    await lifecycle.get("session_start")?.({}, ctx());

    const res = await tools.get("get_subagent_result").execute("tc-read", { agent_id: id }, undefined, undefined, ctx());
    const out = textOf(res);
    expect(out).not.toContain("Agent not found");
    expect(out).toContain("THE-RESULT-PAYLOAD");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("once read, a session switch DOES evict it — the fix stays surgical, no leak", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnCompletedBackgroundAgent(tools);

    // LLM reads the result → resultConsumed=true.
    const first = await tools.get("get_subagent_result").execute("tc-read1", { agent_id: id }, undefined, undefined, ctx());
    expect(textOf(first)).toContain("THE-RESULT-PAYLOAD");

    // Now a session switch SHOULD clean it up (consumed records are not preserved).
    await lifecycle.get("session_before_switch")?.();

    const second = await tools.get("get_subagent_result").execute("tc-read2", { agent_id: id }, undefined, undefined, ctx());
    expect(textOf(second)).toContain("Agent not found");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });
});
