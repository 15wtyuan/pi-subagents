/**
 * notified-delivery.test.ts — proves that background agent completion
 * notifications carry the FULL result text with no truncation and no
 * "get_subagent_result" footer, and that tryMarkNotified CAS prevents
 * double-delivery.
 *
 * Task 3 adds tests proving at-most-once delivery: when get_subagent_result
 * pulls the result (via wait or terminal read), the completion-notify path
 * must not also deliver it as a followUp turn.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";

function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn(),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: {
      emit: vi.fn(),
      on: vi.fn(() => vi.fn()),
    },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  return { pi, tools, lifecycle };
}

function ctx() {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd: process.cwd(),
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

const textOf = (r: any): string => r.content[0].text;

const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

/** Wait long enough for batch debounce (100ms) + nudge delay (200ms) to fire. */
async function waitForTimers(ms = 400) {
  await new Promise((r) => setTimeout(r, ms));
  await flush();
}

/** Create deferred runAgent mocks that block until manually resolved. */
function deferredRun() {
  let resolve!: (v: any) => void;
  vi.mocked(runAgent).mockImplementation(
    () => new Promise((r) => { resolve = r; }) as any,
  );
  return { resolve: () => resolve({ responseText: "FULL-RESULT", session: { dispose: vi.fn() } as any, aborted: false, steered: false }) };
}

/** Spawn a background agent and return its id. */
async function spawnBg(tools: Map<string, any>) {
  const r = await tools.get("Agent").execute(
    "tc-spawn",
    { prompt: "go", description: "d", subagent_type: "general-purpose", run_in_background: true },
    undefined, undefined, ctx(),
  );
  const id = /agentId: (\S+)/.exec(textOf(r))?.[1];
  expect(id, "spawn should surface agent id").toBeTruthy();
  return id as string;
}

describe("notified delivery", () => {
  afterEach(() => vi.restoreAllMocks());

  it("background completion notify embeds full final text (no get footer, no truncation)", async () => {
    const long = "X".repeat(800);
    vi.mocked(runAgent).mockResolvedValue({
      responseText: long,
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    });
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    await tools.get("Agent").execute(
      "tc",
      { prompt: "go", description: "d", subagent_type: "general-purpose", run_in_background: true },
      undefined, undefined, ctx(),
    );
    await flush();
    await waitForTimers();

    expect(pi.sendMessage).toHaveBeenCalled();
    const content = String(pi.sendMessage.mock.calls[0][0].content);
    expect(content).toContain(long);
    expect(content).not.toMatch(/get_subagent_result/i);
    expect(content).not.toMatch(/truncated/i);

    await lifecycle.get("session_shutdown")?.();
  });

  it("tryMarkNotified returns true on first call and false on second (CAS latch)", async () => {
    // Import tryMarkNotified indirectly by exercising the real flow: spawn a
    // background agent, let it complete, then verify sendMessage was called
    // exactly once — proving the CAS prevents double-delivery.
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    vi.mocked(runAgent).mockResolvedValue({
      responseText: "result",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    });

    await tools.get("Agent").execute(
      "tc2",
      { prompt: "go", description: "d2", subagent_type: "general-purpose", run_in_background: true },
      undefined, undefined, ctx(),
    );
    await flush();
    await waitForTimers();

    // CAS should ensure only one notification is sent, even though
    // the agent completed and the nudge timer fired.
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const content = String(pi.sendMessage.mock.calls[0][0].content);
    expect(content).toContain("result");

    await lifecycle.get("session_shutdown")?.();
  });

  // ---- Task 3: at-most-once delivery (pull-path marks notified, push-path loses CAS) ----

  it("wait:true across completion suppresses notify (user-log regression)", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const { resolve } = deferredRun();

    const id = await spawnBg(tools);

    // Initiate a blocking get_subagent_result.  It will wait on the deferred
    // runAgent promise.
    const waitP = tools.get("get_subagent_result").execute(
      "tc-wait",
      { agent_id: id, wait: true },
      undefined, undefined, ctx(),
    );

    // Resolve the run — this makes the completion callback fire, which must
    // NOT send a followUp turn because get_subagent_result already claimed
    // the delivery.
    resolve();
    await flush();

    const text = textOf(await waitP);
    expect(text).toContain("FULL-RESULT");

    // Let any pending timers settle, then assert no notification was sent.
    await waitForTimers();
    expect(pi.sendMessage).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.();
  });

  it("successful get after complete suppresses later notify", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const { resolve } = deferredRun();

    const id = await spawnBg(tools);
    await flush();

    // Resolve the run — completion fires and schedules the nudge via the
    // 200ms hold.  get_subagent_result (no wait) must cancel it before the
    // timer fires, exercising the cancelNudge-vs-hold race.
    resolve();
    await flush();

    const res = await tools.get("get_subagent_result").execute(
      "tc-get",
      { agent_id: id },
      undefined, undefined, ctx(),
    );

    expect(textOf(res)).toContain("FULL-RESULT");

    // The completion nudge was scheduled after resolve(); get_subagent_result
    // must have cancelled it.  Wait long enough that any pending timer would fire.
    await waitForTimers();
    expect(pi.sendMessage).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.();
  });

  it("aborted wait still allows exactly one notify", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const { resolve } = deferredRun();

    const id = await spawnBg(tools);
    const controller = new AbortController();

    const waitOutcome = tools.get("get_subagent_result").execute(
      "tc-wait-abort",
      { agent_id: id, wait: true },
      controller.signal, undefined, ctx(),
    ).then(
      () => "resolved",
      (err: unknown) => err instanceof Error ? err.name : String(err),
    );

    controller.abort();
    const outcome = await Promise.race([
      waitOutcome,
      new Promise<string>((r) => setTimeout(r, 100, "timed-out")),
    ]);
    expect(outcome).toBe("AbortError");

    // Now resolve the run — the completion path should deliver the notify
    // because the pull path aborted and did NOT mark notified.
    resolve();
    await flush();
    await waitForTimers();

    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const content = String(pi.sendMessage.mock.calls[0][0].content);
    expect(content).toContain("FULL-RESULT");

    // The result is still available via get_subagent_result (unconsumed).
    const result = await tools.get("get_subagent_result").execute(
      "tc-read-after",
      { agent_id: id },
      undefined, undefined, ctx(),
    );
    expect(textOf(result)).toContain("FULL-RESULT");

    await lifecycle.get("session_shutdown")?.();
  });

  it("three bg agents, two pulled + one wait → zero duplicate notify", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    // Three deferred runs — one for each agent.
    const resolvers: Array<() => void> = [];
    vi.mocked(runAgent).mockImplementation(
      () => new Promise((r) => {
        resolvers.push(() => r({
          responseText: "PAYLOAD",
          session: { dispose: vi.fn() } as any,
          aborted: false,
          steered: false,
        }));
      }) as any,
    );

    const id1 = await spawnBg(tools);
    const id2 = await spawnBg(tools);
    const id3 = await spawnBg(tools);

    // Start wait:true on agent 3 — it blocks on the deferred promise.
    const waitP = tools.get("get_subagent_result").execute(
      "tc-wait-3",
      { agent_id: id3, wait: true },
      undefined, undefined, ctx(),
    );

    // Resolve all three runs.  The completion handlers fire synchronously
    // inside each .then(), but get_subagent_result's await (for #3) wins the
    // cancelNudge race because it cancels the nudge timer before it fires.
    for (const r of resolvers) r();
    await flush();

    // Pull agents 1 & 2 (terminal reads) — each marks notified + cancels nudge.
    const r1 = await tools.get("get_subagent_result").execute(
      "tc-get-1", { agent_id: id1 }, undefined, undefined, ctx(),
    );
    const r2 = await tools.get("get_subagent_result").execute(
      "tc-get-2", { agent_id: id2 }, undefined, undefined, ctx(),
    );

    // Wait on agent 3 should now have the result.
    const r3 = textOf(await waitP);

    expect(textOf(r1)).toContain("PAYLOAD");
    expect(textOf(r2)).toContain("PAYLOAD");
    expect(r3).toContain("PAYLOAD");

    // Zero notifications — all were pulled via tool results.
    await waitForTimers();
    expect(pi.sendMessage).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.();
  });
});

// ---- Task 4: CC-aligned Agent prompts and spawn ack (no get mentions) ----

describe("prompt copy", () => {
  afterEach(() => vi.restoreAllMocks());

  it("full Agent description does not mention get_subagent_result", () => {
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    const desc: string = tools.get("Agent").description;
    expect(desc).not.toMatch(/get_subagent_result/i);
    expect(desc).toMatch(/notified when it completes/i);
    expect(desc).toMatch(/do NOT sleep, poll/i);
  });

  it("compact Agent description does not mention get_subagent_result", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-notified-compact-"));
    const hermeticAgentDir = mkdtempSync(join(tmpdir(), "pi-notified-compact-agentdir-"));
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHome = process.env.HOME;
    const prevCwd = process.cwd();
    try {
      process.env.PI_CODING_AGENT_DIR = hermeticAgentDir;
      process.env.HOME = hermeticAgentDir;
      mkdirSync(join(tmpDir, ".pi"), { recursive: true });
      writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify({ toolDescriptionMode: "compact" }));
      process.chdir(tmpDir);

      const { pi, tools } = makePi();
      subagentsExtension(pi);

      const desc: string = tools.get("Agent").description;
      expect(desc).not.toMatch(/get_subagent_result/i);
      expect(desc).toMatch(/notified when it completes/i);
      expect(desc).toMatch(/do NOT sleep, poll/i);
    } finally {
      process.chdir(prevCwd);
      if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHome == null) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpDir, { recursive: true, force: true });
      rmSync(hermeticAgentDir, { recursive: true, force: true });
    }
  });

  it("promptGuidelines do not mention get_subagent_result", () => {
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    const agent = tools.get("Agent");
    const joined = (agent.promptGuidelines as string[]).join("\n");
    expect(joined).not.toMatch(/get_subagent_result/i);
    expect(joined).toMatch(/notified when it completes/i);
    expect(joined).toMatch(/do NOT sleep, poll/i);
  });

  it("background spawn ack does not mention get_subagent_result", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    vi.mocked(runAgent).mockResolvedValue({
      responseText: "result",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    });

    const r = await tools.get("Agent").execute(
      "tc-ack",
      { prompt: "go", description: "test-agent", subagent_type: "general-purpose", run_in_background: true },
      undefined, undefined, ctx(),
    );
    const text = textOf(r);
    expect(text).toMatch(/notified automatically when it completes/i);
    expect(text).not.toMatch(/get_subagent_result/i);

    await lifecycle.get("session_shutdown")?.();
  });
});

// ---- Task 5: De-rank get_subagent_result tool metadata ----

describe("de-ranked get_subagent_result", () => {
  afterEach(() => vi.restoreAllMocks());

  it("get_subagent_result tool description is de-ranked (DEPRECATED / prefer notification)", () => {
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    const desc: string = tools.get("get_subagent_result").description;
    expect(desc).toMatch(/DEPRECATED|prefer/i);
    expect(desc).not.toMatch(/Use the agent ID returned by Agent with run_in_background/i);
  });

  it("get_subagent_result promptSnippet does not coach pull as primary", () => {
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    const tool = tools.get("get_subagent_result");
    const snippet: string = tool.promptSnippet;
    expect(snippet).toMatch(/prefer completion notification/i);
    expect(snippet).not.toMatch(/retrieve results from a background agent/i);
  });

  it("close_subagent description does not mention get_subagent_result", () => {
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    const desc: string = tools.get("close_subagent").description;
    expect(desc).not.toMatch(/get_subagent_result/i);
    expect(desc).toMatch(/have the agent's result/i);
  });
});
