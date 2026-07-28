# CC-aligned Result Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align background subagent result delivery with Claude Code: fg = tool_result only; bg = one full-text notify; `notified` CAS; hide `get_subagent_result` from orchestrator prompts; keep group join as packing only.

**Architecture:** Rename `resultConsumed` → `notified`. Background completion uses synchronous CAS (`tryMarkNotified` / `tryNotify`) so pull and push cannot both deliver. Notifications embed full final text (no get-inducing truncation). Agent tool copy mirrors Claude Code `AgentTool/prompt.ts` + async launch ack; main surfaces never name `get_subagent_result`. Group join filters on `!notified` only.

**Tech Stack:** TypeScript, vitest, existing `src/index.ts` extension entry, `AgentManager`, `GroupJoinManager`, pi `sendMessage({ deliverAs: "followUp", triggerTurn: true })`.

**Spec:** `docs/superpowers/specs/2026-07-28-cc-aligned-result-delivery-design.md`

## Global Constraints

- Do **not** delete the `get_subagent_result` tool registration.
- Do **not** name `get_subagent_result` in Agent description (full/compact), `promptGuidelines`, background spawn tool_result text, or notify content/footer.
- Notify `<result>` = **full** `record.result` (escape XML); no 300/500 truncation for model content.
- Group join **retained** (smart default); only packing, correctness via `notified`.
- `wait:true` cancel must **not** set `notified` (keep #158).
- Per-task **commits allowed** on `session-view` branch for this SDD run (human-approved override of AGENTS.md). No push / tag / main. Final merge stays human-controlled.
- After code changes: `npm run lint && npm run typecheck && npm run test`.
- No `any` unless necessary; no inline imports; match biome style.

## File map

| File | Role |
|---|---|
| `src/types.ts` | `resultConsumed` → `notified` |
| `src/agent-manager.ts` | fg sets `notified`; `clearCompleted` skip flag |
| `src/index.ts` | CAS notify path, full-text format, spawn/prompt copy, get tool de-rank, drop hold correctness |
| `test/notified-delivery.test.ts` | **New** dual-delivery + CAS matrix |
| `test/agent-manager.test.ts` | field rename + comments |
| `test/clear-completed-wiring.test.ts` | field rename |
| `test/wait-queued.test.ts` | still valid; adjust timings if hold removed |
| `test/tool-description-mode.test.ts` / `test/prompts.test.ts` | assert no get name in Agent description |
| `test/status-note-wiring.test.ts` | unchanged intent (already forbids get in error hints) |
| `CHANGELOG.md` / `README.md` | BREAKING behavior + docs |
| `examples/agent-tool-description.md` | if it mentions get / old poll guidance |

---

### Task 1: Rename `resultConsumed` → `notified`

**Files:**
- Modify: `src/types.ts`
- Modify: `src/agent-manager.ts`
- Modify: `src/index.ts` (all references)
- Modify: `test/agent-manager.test.ts`, `test/clear-completed-wiring.test.ts`, any other test hit by rename

**Interfaces:**
- Produces: `AgentRecord.notified?: boolean` — true once final result was delivered to parent LLM (fg tool_result, bg notify, or successful get).

- [ ] **Step 1: Rename field and comments**

In `src/types.ts`:

```ts
/** Set once the final result has been delivered to the parent LLM (fg tool_result, bg notify, or successful get). Suppresses further completion notifications. */
notified?: boolean;
```

Replace every `resultConsumed` in `src/` and `test/` with `notified`. Update comments that say “consumed via get_subagent_result only”.

- [ ] **Step 2: Run focused tests**

```bash
npx vitest run test/agent-manager.test.ts test/clear-completed-wiring.test.ts
```

Expect: pass (behavior unchanged, rename only).

- [ ] **Step 3: Commit**

```bash
git add -A && git commit -m "refactor: rename resultConsumed to notified"
```

---

### Task 2: CAS helpers + full-text notification format

**Files:**
- Modify: `src/index.ts` (`formatTaskNotification`, `buildNotificationDetails`, notify send sites)
- Test: `test/notified-delivery.test.ts` (create; start with format + CAS unit-level via extension mock)

**Interfaces:**
- Produces:
  - `function tryMarkNotified(record: AgentRecord): boolean` — returns true if this caller won the latch
  - `formatTaskNotification(record)` — no maxLen; full escaped result
  - UI `resultPreview` may still truncate for **display only** (renderer details), not model `content`

- [ ] **Step 1: Write failing tests for notify content**

Create `test/notified-delivery.test.ts` using the same `makePi` / mock `runAgent` pattern as `test/status-note-wiring.test.ts` and `test/wait-queued.test.ts`.

```ts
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
  // bind session_start if required by extension
  await tools.get("Agent").execute("tc", {
    prompt: "go", description: "d", subagent_type: "general-purpose", run_in_background: true,
  }, undefined, undefined, ctx());
  await flush();
  await new Promise((r) => setTimeout(r, 50)); // allow onComplete path

  expect(pi.sendMessage).toHaveBeenCalled();
  const content = String(pi.sendMessage.mock.calls[0][0].content);
  expect(content).toContain(long);
  expect(content).not.toMatch(/get_subagent_result/i);
  expect(content).not.toMatch(/truncated/i);
});
```

- [ ] **Step 2: Run test — expect fail** (still truncated / footer present)

```bash
npx vitest run test/notified-delivery.test.ts
```

- [ ] **Step 3: Implement format + CAS**

In `src/index.ts`:

```ts
function tryMarkNotified(record: AgentRecord): boolean {
  if (record.notified) return false;
  record.notified = true;
  return true;
}

function formatTaskNotification(record: AgentRecord): string {
  // ... status/usage same as today ...
  const resultBody = record.result?.trim() ? record.result : "No output.";
  return [
    `<task-notification>`,
    // ... tags ...
    `<result>${escapeXml(resultBody)}</result>`,
    // usage ...
    `</task-notification>`,
  ].filter(Boolean).join("\n");
}
```

`emitIndividualNudge` / group deliver:

```ts
function emitIndividualNudge(record: AgentRecord) {
  if (!tryMarkNotified(record)) return;
  const notification = formatTaskNotification(record);
  const footer = (record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : "")
    + resumeOnErrorHint(record);
  // NO "Use get_subagent_result…"
  pi.sendMessage({ customType: "subagent-notification", content: notification + footer, display: true, details: buildNotificationDetails(...) },
    { deliverAs: "followUp", triggerTurn: true });
}
```

Group path:

```ts
const unnotified = records.filter((r) => !r.notified);
// reclaim only those that win CAS
const toSend = unnotified.filter((r) => tryMarkNotified(r));
if (toSend.length === 0) { widget.update(); return; }
// map formatTaskNotification; NO get footer
```

Important: if group callback previously re-checked `resultConsumed` at send time without CAS-at-send, switch to tryMark at send so late pull cannot race after filter but before send.

For UI details only, keep a display truncation in `buildNotificationDetails` (e.g. 500 chars + `…`) — that is not model XML.

- [ ] **Step 4: Run test — expect pass**

```bash
npx vitest run test/notified-delivery.test.ts
```

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "fix: full-text task-notification with notified CAS"
```

---

### Task 3: Pull path marks `notified` immediately; dual-delivery regression

**Files:**
- Modify: `src/index.ts` (`get_subagent_result` execute)
- Modify: `test/notified-delivery.test.ts`
- Review: `test/wait-queued.test.ts` (cancel still notifies once)

**Interfaces:**
- After successful wait/await when status is terminal: **first** statement after await settles is `record.notified = true` (or `tryMarkNotified`), then build output.
- Abort before body returned: do not set `notified`.

- [ ] **Step 1: Write failing dual-delivery tests**

```ts
it("wait:true across completion suppresses notify (user-log regression)", async () => {
  let resolveRun!: (v: any) => void;
  vi.mocked(runAgent).mockImplementation(() => new Promise((r) => { resolveRun = r; }));
  const { pi, tools } = makePi();
  subagentsExtension(pi);
  const spawn = await tools.get("Agent").execute(..., { run_in_background: true }, ...);
  const id = textOf(spawn).match(/Agent ID: (\S+)/)![1];

  const waitP = tools.get("get_subagent_result").execute("w", { agent_id: id, wait: true }, ...);
  resolveRun({ responseText: "FULL-RESULT", session: { dispose: vi.fn() }, aborted: false, steered: false });
  await flush();
  const text = textOf(await waitP);
  expect(text).toContain("FULL-RESULT");
  await new Promise((r) => setTimeout(r, 100));
  expect(pi.sendMessage).not.toHaveBeenCalled();
});

it("successful get after complete suppresses later notify", async () => { /* complete, get, assert no sendMessage */ });

it("aborted wait still allows exactly one notify", async () => {
  // mirror wait-queued abort test intent; assert sendMessage once after complete
});
```

Also: three-agent group where two get + one wait → zero sendMessage (or only if someone unnotified — all three pulled → zero).

- [ ] **Step 2: Run — expect fail if mark still after long formatting / after hold fire**

- [ ] **Step 3: Fix get execute**

```ts
if (params.wait && (record.status === "running" || record.status === "queued")) {
  while (record.status === "queued") {
    await abortable(new Promise<void>((r) => setTimeout(r, QUEUE_WAIT_POLL_MS)), signal);
  }
  if (record.promise) await abortable(record.promise, signal);
}

// IMMEDIATELY after wait settles (and for non-wait terminal reads):
if (record.status !== "running" && record.status !== "queued") {
  record.notified = true;
  // cancel any leftover pending timer if still used
}
// then build output string...
```

OnComplete path for background: only schedule notify / groupJoin when `!record.notified` at entry; emit path uses tryMark again.

**Remove NUDGE_HOLD correctness dependency:**

- Option A (preferred): call `emitIndividualNudge` / group deliver **directly** (or `queueMicrotask`) without 200ms hold; CAS is enough.
- Option B: keep hold only as cosmetichedding but cancel on notify mark is not required for correctness.

If hold removed, update `wait-queued.test.ts` timeouts that sleep 350ms “for hold”; can flush microtasks instead.

Queued wait poll interval: keep a small poll (e.g. 50ms) independent of NUDGE_HOLD.

- [ ] **Step 4: Run delivery + wait-queued tests**

```bash
npx vitest run test/notified-delivery.test.ts test/wait-queued.test.ts test/clear-completed-wiring.test.ts test/status-note-wiring.test.ts
```

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "fix: at-most-once delivery via notified latch on pull and push"
```

---

### Task 4: CC-aligned Agent prompts and spawn ack (no get mentions)

**Files:**
- Modify: `src/index.ts` — `fullAgentToolDescription`, `compactAgentToolDescription`, `promptGuidelines`, `run_in_background` param description, background spawn `textResult`
- Modify: `examples/agent-tool-description.md` if present and diverges
- Test: `test/tool-description-mode.test.ts` and/or `test/notified-delivery.test.ts` prompt assertions

**Reference source (read-only):**

- `F:\WorkSpace\projects\claude-code-clone\src\tools\AgentTool\prompt.ts` (`getPrompt` usage notes)
- Async launch mapping in `AgentTool.tsx` ~1328–1331

**Mapping:**

| CC | pi |
|---|---|
| SendMessage `to` | `Agent` `resume=<id\|name>` / `steer_subagent` |
| TaskOutput | do not mention |
| Read/tail output_file | optional: Read/bash on `output_file` path only |

- [ ] **Step 1: Write failing prompt assertions**

```ts
it("Agent description does not mention get_subagent_result", () => {
  const { tools } = makePi();
  subagentsExtension(pi);
  const desc = tools.get("Agent").description as string;
  expect(desc).not.toMatch(/get_subagent_result/i);
  expect(desc).toMatch(/notified when it completes/i);
  expect(desc).toMatch(/do NOT sleep, poll/i);
});

it("background spawn ack does not mention get_subagent_result", async () => {
  // spawn bg, expect text mirrors CC async_launched spirit
  expect(text).toMatch(/notified automatically when it completes/i);
  expect(text).not.toMatch(/get_subagent_result/i);
});
```

Also assert `tools.get("Agent").promptGuidelines` joined string has no get name.

- [ ] **Step 2: Rewrite copy**

**`run_in_background` param:**

```ts
description: "Set to true to run this agent in the background. You will be notified when it completes."
```

**Usage notes (full)** — transplant CC bullets:

```text
- You can optionally run agents in the background using the run_in_background parameter. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.
- Foreground vs background: Use foreground (default) when you need the agent's results before you can proceed — e.g., research agents whose findings inform your next steps. Use background when you have genuinely independent work to do in parallel.
- To continue a previously spawned agent, use Agent with resume=<id or name>, or steer_subagent while it is running. The agent resumes with its full context preserved.
- When the agent is done, it will return a single message back to you. The result returned by the agent is not visible to the user. To show the user the result, you should send a text message back to the user with a concise summary of the result.
```

Keep pi-only: worktree, schedule, maxTurns, custom agents paths, writing-the-prompt section (already CC-like).

**compact:** same semantic bullets, shorter; still no get; still “notified… never poll”.

**Spawn ack** (background):

```text
Async agent launched successfully.
agentId: {id} (internal ID - do not mention to user. Use Agent resume='{id}' or steer_subagent to continue this agent.)
Name: {name}
Type: {displayName}
Description: {description}
The agent is working in the background. You will be notified automatically when it completes.
Do not duplicate this agent's work — avoid working with the same files or topics it is using. Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.
output_file: {path}
```

Drop queued-line only if still needed for concurrency honesty — if kept, one factual line OK.

- [ ] **Step 3: Run prompt tests + tool-description-mode**

```bash
npx vitest run test/notified-delivery.test.ts test/tool-description-mode.test.ts
```

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "docs(prompts): align Agent tool copy with Claude Code; hide get_subagent_result"
```

---

### Task 5: De-rank `get_subagent_result` tool metadata

**Files:**
- Modify: `src/index.ts` tool registration for GET_RESULT
- File header comment at top of `src/index.ts` if it advertises get as primary

- [ ] **Step 1: Set minimal description/snippet**

```ts
description:
  "DEPRECATED for normal orchestration. Prefer the automatic completion notification for background agents. " +
  "Optional: inspect status, re-read a finished agent's final text, or pass verbose for the conversation transcript.",
promptSnippet: "Optional agent status/transcript (prefer completion notifications)",
// parameters: keep agent_id / wait / verbose but soften wait description:
// wait: "Block until the agent completes. Prefer letting the completion notification arrive instead."
```

Do **not** add get to Agent `promptGuidelines`.

- [ ] **Step 2: Assert tools still register; snippet lacks “retrieve results from a background agent” as primary coaching**

```ts
expect(tools.get("get_subagent_result").description).toMatch(/DEPRECATED|prefer/i);
expect(tools.get("get_subagent_result").description).not.toMatch(/Use the agent ID returned by Agent with run_in_background/i);
```

Keep execute behavior from Task 3.

- [ ] **Step 3: Run related tests**

```bash
npx vitest run test/notified-delivery.test.ts test/wait-queued.test.ts test/foreground-result-retrieval.test.ts
```

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "chore: de-rank get_subagent_result tool prompt"
```

---

### Task 6: README + CHANGELOG

**Files:**
- Modify: `CHANGELOG.md` under `## [Unreleased]`
- Modify: `README.md` (features / background / tools sections that sell get as primary)

- [ ] **Step 1: CHANGELOG**

Under `### Changed`:

```markdown
- **BREAKING: Background agent results follow Claude Code’s single-channel delivery.** Background completion pushes one `<task-notification>` containing the **full** final text (no truncated “use get_subagent_result” tease). The parent should treat notify as the result — do not poll. Successful `get_subagent_result` on a terminal agent sets `notified` and **suppresses** the later notify (same CAS idea as Claude Code’s `task.notified`). Agent tool descriptions and spawn acks are rewritten to match Claude Code wording (foreground vs background, “do NOT sleep/poll”, continue via `resume`/`steer_subagent`) and **no longer mention** `get_subagent_result`. That tool remains registered as a deprecated escape hatch (status / verbose transcript). Smart group join is unchanged as a packing optimization only. Migration: stop using `bg + wait:true` as a sync RPC — use foreground `Agent` when you need the result before continuing; for parallel work, end the turn and wait for notifications.
```

One bullet only for this PR/issue pair.

- [ ] **Step 2: README**

Update any bullet that says poll get for results; describe notify-first; list `get_subagent_result` as optional/debug.

- [ ] **Step 3: Commit**

```bash
git add -A && git commit -m "docs: document CC-aligned result delivery (BREAKING behavior)"
```

---

### Task 7: Full verification

- [ ] **Step 1: Full suite**

```bash
npm run lint
npm run typecheck
npm run test
```

Fix all failures (search remaining `resultConsumed`, get footer strings, hold-timing flakes).

- [ ] **Step 2: Grep gate**

```bash
rg -n "resultConsumed" src test
rg -n "get_subagent_result" src/index.ts
rg -n "use get_subagent_result for full" src
```

Expect: no `resultConsumed`. `get_subagent_result` only at tool name constant, registerTool name, and deprecated get tool body — **not** in Agent description strings or spawn/notify templates.

- [ ] **Step 3: Report done with test evidence**

Do not claim complete without command output.

---

## Implementation notes / pitfalls

1. **Group CAS:** Filter `!notified` then `tryMarkNotified` each — if mark fails mid-loop, skip that member. Never send then mark.
2. **escapeXml on full result:** Large results OK; ensure no double-escape.
3. **status-note-wiring** already expects error hints without `get_subagent_result` — do not reintroduce get in `resumeOnErrorHint`.
4. **print-mode / e2e** may drive bg via get_wait — still valid internal harness; behavior must remain correct under notified rules.
5. **Foreground** already sets notified before onComplete — keep that order.
6. **auto_close / cleanup** keyed on notified for skipUnconsumed — rename only, semantics “un-delivered results survive session switch” stay.

---

## Execution handoff

Plan complete and saved to `docs/superpowers/plans/2026-07-28-cc-aligned-result-delivery.md`.

**Two execution options:**

1. **Subagent-driven (recommended)** — `superpowers:subagent-driven-development` — fresh subagent per task, review between tasks  
2. **Inline** — `superpowers:executing-plans` — batch execute with checkpoints  

Which approach?  
