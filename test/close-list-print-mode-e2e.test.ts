/**
 * close-list-print-mode-e2e.test.ts — REAL end-to-end coverage of the
 * `list_subagents` and `close_subagent` tools through the headless print-mode
 * host (`test/helpers/print-mode-runner.ts`).
 *
 * Sibling of subagents-print-mode-e2e.test.ts: same scripted faux provider (no
 * network, CI-safe), same real pi-mono session + real `runAgent` + real hold
 * condition. Here the parent drives the full close/list lifecycle end-to-end:
 * spawn a background child, let it complete, `list_subagents` (asserts the
 * child's memorable name + `completed` status surface), `close_subagent` by
 * NAME (asserts `closed`), then `get_subagent_result` by the same name
 * (asserts `Agent not found` — the record is really gone).
 *
 * The parent's tool sequence is driven from its own context (which tool results
 * are already in history), and the child's NAME is read out of the real spawn
 * envelope — not hard-coded — so a broken name/resolve path fails the run.
 */
import type { Context } from "@earendil-works/pi-ai";
import { fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentToolResults,
  type PrintModeRun,
  runPrintMode,
} from "./helpers/print-mode-runner.js";

// Real pi-mono (loader + dynamic extension import + two live sessions) — a cold
// run under full-suite CPU contention can exceed vitest's 5s default.
vi.setConfig({ testTimeout: 30_000 });

const LIVE = /^(1|true|yes)$/i.test(process.env.PI_E2E_LIVE ?? "");

/** Whether a tool with the given name was already called by the parent. */
function toolCalled(ctx: Context, name: string): boolean {
  return ctx.messages.some(
    (m) => m.role === "assistant" &&
      (m.content as Array<{ type?: string; name?: string }>).some(
        (b) => b.type === "toolCall" && b.name === name,
      ),
  );
}

/** How many times the parent called a given tool. */
function toolCallCount(ctx: Context, name: string): number {
  let n = 0;
  for (const m of ctx.messages) {
    if (m.role !== "assistant") continue;
    for (const b of m.content as Array<{ type?: string; name?: string }>) {
      if (b.type === "toolCall" && b.name === name) n++;
    }
  }
  return n;
}

/** Text of the most recent tool result with the given toolName, or "". */
function lastToolResult(ctx: Context, toolName: string): string {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i];
    if (m.role !== "toolResult") continue;
    if ((m as { toolName?: string }).toolName !== toolName) continue;
    return ((m.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
  }
  return "";
}

describe.skipIf(LIVE)("close/list print-mode e2e (scripted faux, real pi-mono)", () => {
  let run: PrintModeRun | undefined;

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
  });

  it("lists a completed background child, closes it by NAME, then can't find it", async () => {
    // The parent's turn is a scripted state machine keyed off its own history:
    //   1. no Agent yet                → spawn a background child
    //   2. child spawned, not awaited  → get_subagent_result(wait) to drive it done
    //   3. child done, no list yet     → list_subagents (child is `completed` now)
    //   4. list done, no close yet     → close_subagent by NAME
    //   5. closed, one get_result so far→ get_subagent_result by NAME (verify gone)
    //   6. everything done             → final text answer
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const respond = async (ctx: Context) => {
      const isParent = (ctx.tools ?? []).some((t) => t.name === "Agent");
      if (!isParent) {
        await sleep(30); // a real background turn the parent explicitly waits on
        return "CHILD_DONE";
      }

      // Read the child's memorable name out of the real background spawn envelope
      // ("Name: <name>\n"), so list/close/get are driven by the real name.
      const spawnResult = lastToolResult(ctx, "Agent");
      const name = spawnResult.match(/Name:\s*(\S+)/)?.[1];
      const getCalls = toolCallCount(ctx, "get_subagent_result");

      if (!toolCalled(ctx, "Agent")) {
        return fauxToolCall("Agent", {
          subagent_type: "general-purpose",
          description: "bg work",
          prompt: "Do background work.",
          run_in_background: true,
        });
      }
      // First get_subagent_result: wait for the child so listing sees it `completed`.
      if (name && getCalls === 0) {
        return fauxToolCall("get_subagent_result", { agent_id: name, wait: true });
      }
      if (name && !toolCalled(ctx, "list_subagents")) {
        return fauxToolCall("list_subagents", {});
      }
      if (name && !toolCalled(ctx, "close_subagent")) {
        return fauxToolCall("close_subagent", { agent_ids: [name] });
      }
      // Second get_subagent_result (after close): the record must be gone.
      if (name && getCalls === 1) {
        return fauxToolCall("get_subagent_result", { agent_id: name });
      }
      return fauxText(`Done with ${name ?? "?"}.`);
    };

    run = await runPrintMode({ prompt: "Spawn, list, close, verify.", hold: true, respond });

    // The child ran to completion in the background (its envelope came back).
    expect(agentToolResults(run.parentSession)[0]).toMatch(/background/i);

    // The name the parent used, recovered from the real spawn envelope.
    const spawnEnvelope = agentToolResults(run.parentSession)[0];
    const name = spawnEnvelope.match(/Name:\s*(\S+)/)?.[1];
    expect(name, "background spawn should surface a memorable Name").toBeTruthy();

    // Collect every tool result the parent got, keyed by tool.
    const resultsFor = (tool: string): string[] => {
      const out: string[] = [];
      for (const m of run!.parentSession.messages) {
        if (m.role !== "toolResult") continue;
        if ((m as { toolName?: string }).toolName !== tool) continue;
        out.push(((m.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join(""));
      }
      return out;
    };

    // list_subagents: names the child and reports it completed.
    const listOut = resultsFor("list_subagents").join("\n");
    expect(listOut).toContain(name as string);
    expect(listOut).toMatch(/completed/i);

    // close_subagent by NAME: the tool reports it closed.
    const closeOut = resultsFor("close_subagent").join("\n");
    expect(closeOut).toContain(`${name}: closed`);

    // get_subagent_result: the first call (wait:true) returned the child's output;
    // the second (after close) must report the record is gone.
    const getResults = resultsFor("get_subagent_result");
    expect(getResults.length).toBe(2);
    expect(getResults[0]).toContain("CHILD_DONE"); // waited for the real completion
    expect(getResults[1]).toMatch(/Agent not found/i); // closed → no longer resolvable
  });
});
