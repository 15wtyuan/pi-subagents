# SessionView 全屏视图与 subagent 关闭生命周期 — 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 删除 Conversation Viewer，用 pi 原生组件构建全屏 SessionView 实现主流程/subagent "切换式共用 TUI"，支持用户直接向 subagent 追加消息，并引入 close 生命周期（ended 持久保留直到主 agent 主动关闭）。

**Architecture:** 全屏 overlay（`ctx.ui.custom({overlay: true})`）内复刻主 TUI 布局：pi 原生消息组件渲染 transcript（照搬 `interactive-mode.ts` 的 `subscribeToAgent`/`renderSessionItems` 接线）、pi `CustomEditor` 作为输入框、底部 fleet 栏做会话切换器。AgentManager 增加 close/confirmClose/pending-close 语义；ended agent 不再自动清理（内存级保留）。

**Tech Stack:** TypeScript、vitest、`@earendil-works/pi-coding-agent`（≥0.81.1，UI 组件导出自此版本验证）、`@earendil-works/pi-tui`。

**Spec:** `docs/superpowers/specs/2026-07-23-session-view-and-close-lifecycle-design.md`

## Global Constraints

- **禁止 git 提交**：所有任务完成后由用户手动提交。任务不设 commit 步骤，以测试通过为完成标准。
- 只允许从 `@earendil-works/pi-coding-agent` 包根导入（其 `exports` 字段仅暴露 `.` 和 `./rpc-entry`，深路径 import 会运行时报错）。
- 无 `any`（除非绝对必要）；顶层 import，禁止 inline import；跟随 biome 风格（`npm run lint:fix` 可自动修大部分）。
- 新增 UI 组件测试涉及 pi 原生组件时，必须先在测试里调 `initTheme()`（`@earendil-works/pi-coding-agent` 导出），否则组件内全局 theme proxy 抛 "Theme not initialized"。
- 每个任务完成后运行该任务的测试：`npx vitest run test/<file>.test.ts`。最后一个任务跑全量：`npm run lint && npm run typecheck && npm run test`。
- pi 源码参考（只读，已克隆）：`/tmp/pi-src/packages/coding-agent/src/modes/interactive/interactive-mode.ts`——transcript 接线的权威参照。
- `package.json` 的 `peerDependencies` 三个 pi 包从 `>=0.80.0` 提升到 `>=0.81.1`（Task 8 引入组件导入时生效）。

---

### Task 1: `src/names.ts` — 随机命名

**Files:**
- Create: `src/names.ts`
- Test: `test/names.test.ts`

**Interfaces:**
- Produces: `generateAgentName(existing: ReadonlySet<string>, random?: () => number): string` — 返回 `形容词-动物` 格式、不在 `existing` 中的名字。AgentManager（Task 2）用它。

- [ ] **Step 1: 写失败测试**

```ts
// test/names.test.ts
import { describe, expect, it } from "vitest";
import { generateAgentName } from "../src/names.js";

describe("generateAgentName", () => {
  it("returns adjective-animal format", () => {
    const name = generateAgentName(new Set());
    expect(name).toMatch(/^[a-z]+-[a-z]+$/);
  });

  it("avoids existing names", () => {
    // Rigged rng: always picks the first word of each list.
    const name = generateAgentName(new Set(["amber-fox"]), () => 0);
    expect(name).not.toBe("amber-fox");
  });

  it("falls back to a numeric suffix after exhausting retries", () => {
    // All 100 retry attempts collide; deterministic suffix path kicks in.
    const existing = new Set(["amber-fox", "amber-fox-2"]);
    const name = generateAgentName(existing, () => 0);
    expect(name).toBe("amber-fox-3");
  });

  it("two calls with the same rng seed state produce different names when tracked", () => {
    const taken = new Set<string>();
    const a = generateAgentName(taken);
    taken.add(a);
    const b = generateAgentName(taken);
    expect(b).not.toBe(a);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/names.test.ts`
Expected: FAIL（`src/names.js` 不存在）

- [ ] **Step 3: 实现 `src/names.ts`**

```ts
/**
 * names.ts — Memorable random names for subagents (e.g. "brave-otter").
 *
 * Names are the human-friendly alias for agent IDs: accepted by every tool
 * that takes an agent identifier, shown in the fleet bar, widget, and
 * notifications. Unique among alive (non-closed) agents.
 */

const ADJECTIVES = [
  "amber", "brave", "brisk", "calm", "clever", "crisp", "daring", "deft",
  "eager", "early", "faint", "fancy", "fleet", "gentle", "golden", "grand",
  "happy", "hardy", "hasty", "honest", "ivory", "jolly", "keen", "kind",
  "lively", "lucky", "merry", "mighty", "nimble", "noble", "patient", "proud",
  "quick", "quiet", "rapid", "ready", "rugged", "shiny", "silent", "sleek",
  "steady", "stormy", "sunny", "swift", "tidy", "vivid", "witty", "zesty",
] as const;

const ANIMALS = [
  "badger", "bison", "bobcat", "crane", "crow", "deer", "dove", "eagle",
  "falcon", "ferret", "finch", "fox", "gecko", "goose", "hare", "hawk",
  "heron", "ibex", "jaguar", "jay", "koala", "lark", "lemur", "lynx",
  "marten", "mole", "moose", "newt", "otter", "owl", "panda", "puma",
  "quail", "rabbit", "raven", "robin", "salmon", "seal", "sparrow", "stoat",
  "swan", "tiger", "trout", "viper", "vole", "walrus", "weasel", "wolf",
  "wren", "yak", "zebra",
] as const;

const MAX_RETRIES = 100;

/**
 * Generate a unique `adjective-animal` name. `random` is injectable for tests.
 * After MAX_RETRIES collisions, falls back to a deterministic numeric suffix.
 */
export function generateAgentName(existing: ReadonlySet<string>, random: () => number = Math.random): string {
  for (let i = 0; i < MAX_RETRIES; i++) {
    const adj = ADJECTIVES[Math.floor(random() * ADJECTIVES.length)];
    const animal = ANIMALS[Math.floor(random() * ANIMALS.length)];
    const name = `${adj}-${animal}`;
    if (!existing.has(name)) return name;
  }
  const base = `${ADJECTIVES[0]}-${ANIMALS[0]}`;
  let n = 2;
  while (existing.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/names.test.ts`
Expected: 4 passed

---

### Task 2: record.name / record.closing 字段 + manager 命名与 resolve

**Files:**
- Modify: `src/types.ts`（AgentRecord 增加 `name`、`closing`）
- Modify: `src/agent-manager.ts`（spawn 命名、`resolve()`、RunOptions 传名）
- Modify: `src/agent-runner.ts`（RunOptions.agentName → session 名）
- Test: `test/agent-manager.test.ts`（追加 describe 块）

**Interfaces:**
- Consumes: `generateAgentName`（Task 1）
- Produces:
  - `AgentRecord.name: string`、`AgentRecord.closing?: boolean`（Task 3、5、6、8 依赖）
  - `AgentManager.resolve(idOrName: string): AgentRecord | undefined`（Task 5 的所有工具改动依赖）

- [ ] **Step 1: 写失败测试（追加到 `test/agent-manager.test.ts` 文件末尾）**

```ts
describe("AgentManager — naming & resolve", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("spawn assigns a memorable name in adjective-animal format", () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;
    expect(record.name).toMatch(/^[a-z]+-[a-z]+(-\d+)?$/);
  });

  it("two spawns get distinct names", () => {
    manager = new AgentManager();
    resolvedRun();
    const a = manager.spawn(mockPi, mockCtx, "general-purpose", "a", { description: "a", isBackground: true });
    const b = manager.spawn(mockPi, mockCtx, "general-purpose", "b", { description: "b", isBackground: true });
    expect(manager.getRecord(a)!.name).not.toBe(manager.getRecord(b)!.name);
  });

  it("resolve finds by id, by name, and case-insensitively by name", () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;
    expect(manager.resolve(id)?.id).toBe(id);
    expect(manager.resolve(record.name)?.id).toBe(id);
    expect(manager.resolve(record.name.toUpperCase())?.id).toBe(id);
    expect(manager.resolve("nope")).toBeUndefined();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/agent-manager.test.ts`
Expected: FAIL（`record.name` 为 undefined、`manager.resolve` 不存在）

- [ ] **Step 3: 实现**

`src/types.ts` — AgentRecord 增加两个字段（放在 `id` 之后）：

```ts
export interface AgentRecord {
  id: string;
  /** Memorable random name (e.g. "brave-otter"), unique among alive agents. Accepted everywhere agent IDs are. */
  name: string;
  type: SubagentType;
  // ... 其余字段不变
  /** Pending-close: close was requested (e.g. while the user was viewing); finalized on view exit or turn end. */
  closing?: boolean;
  // ...
}
```

`src/agent-manager.ts`：

1. 顶部 import：
```ts
import { generateAgentName } from "./names.js";
```

2. `spawn()` 中 record 创建处，生成 name：

```ts
spawn(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: SpawnOptions,
): string {
  assertValidSpawnCwd(options.cwd);

  const id = randomUUID().slice(0, 17);
  const abortController = new AbortController();
  const existingNames = new Set([...this.agents.values()].map((r) => r.name));
  const record: AgentRecord = {
    id,
    name: generateAgentName(existingNames),
    type,
    description: options.description,
    // ... 其余不变
  };
  // ... 其余不变
}
```

3. 新增 `resolve()`（放在 `getRecord` 旁边）：

```ts
/** Find an agent by exact id or by name (case-insensitive). */
resolve(idOrName: string): AgentRecord | undefined {
  const byId = this.agents.get(idOrName);
  if (byId) return byId;
  const lower = idOrName.toLowerCase();
  for (const record of this.agents.values()) {
    if (record.name.toLowerCase() === lower) return record;
  }
  return undefined;
}
```

4. `startAgent` 调 `runAgent` 时传名（options 里加 `agentName: record.name`）。

`src/agent-runner.ts` — `RunOptions` 增加字段并使用：

```ts
export interface RunOptions {
  /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
  pi: ExtensionAPI;
  /** Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `Explore#a1b2c3d4`). */
  agentId?: string;
  /** Memorable agent name (e.g. "brave-otter") — used in the session name when present. */
  agentName?: string;
  // ... 其余不变
}
```

`runAgent` 中 setSessionName 处改为：

```ts
const baseSessionName = agentConfig?.name ?? type;
const suffix = options.agentName ?? options.agentId?.slice(0, 8);
session.setSessionName(suffix ? `${baseSessionName}#${suffix}` : baseSessionName);
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/agent-manager.test.ts`
Expected: 全部 passed（含存量用例）

---

### Task 3: AgentManager 关闭生命周期

**Files:**
- Modify: `src/agent-manager.ts`
- Test: `test/agent-manager-close.test.ts`

**Interfaces:**
- Consumes: `AgentRecord.name/closing`、`resolve()`（Task 2）
- Produces:
  - `type CloseOutcome = { id: string; name?: string; result: "closed" | "closing" | "not_found" }`
  - `AgentManager.close(ids: string[]): CloseOutcome[]`
  - `AgentManager.confirmClose(id: string): boolean` — SessionView 切出时调用（Task 8 依赖）
  - `AgentManager.setViewingAgent(id: string | undefined): void` — SessionView 绑定/解绑时调用（Task 8 依赖）
  - 构造函数第 5 参 `onClose?: (record: AgentRecord, wasPending: boolean) => void`（Task 5 index.ts 接 `subagents:closed` 事件依赖）

**语义要点（实现前必读，来自 spec §1）：**
- close 是终态；ended 不再被定时清理（删 10 分钟 `cleanup()`）。
- running 的 close：打 `closing` 标记 + 双通道 abort（`abortController.abort()` 兜底原始 run；`session.abort()` 兜底 resume 轮次——resume 轮次不由 spawn 的 controller 控制）。真正的 finalize 发生在该 run 的 completion 路径里（spawn 的 `.then`/`.catch` 或 `resume()` 的收尾），那里检测 `record.closing` 并走关闭分支而不是正常完成分支（**不发 onComplete 通知**）。
- 用户正在查看（`viewingAgentId === id`）→ pending-close：保留 record 与 session，状态落 `stopped`，用户可继续交流；`confirmClose` 时 finalize。
- background agent 的并发计数用 `record.countedInBackground` 标志位精确配对增减（resume 轮次不计数，避免 finalize 时误减）。

- [ ] **Step 1: 写失败测试**

```ts
// test/agent-manager-close.test.ts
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
const mockSession = () => ({ dispose: vi.fn(), abort: vi.fn() } as any);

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
    manager = new AgentManager(() => { completed++; }, 4, undefined, undefined, (record, wasPending) => {
      closed.push({ record, wasPending });
    });
    let settle!: (v: any) => void;
    vi.mocked(runAgent).mockReturnValue(new Promise((r) => { settle = r; }) as any);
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
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/agent-manager-close.test.ts`
Expected: FAIL（close/confirmClose/setViewingAgent 不存在）

- [ ] **Step 3: 实现 `src/agent-manager.ts` 改动**

3a. 类型与构造：

```ts
export type OnAgentClose = (record: AgentRecord, wasPending: boolean) => void;

export type CloseOutcome = {
  /** Canonical agent id (echoes input when not found). */
  id: string;
  name?: string;
  result: "closed" | "closing" | "not_found";
};

export class AgentManager {
  // ... 现有字段
  private onClose?: OnAgentClose;
  /** Agent the user is currently viewing in SessionView (close becomes pending-close). */
  private viewingAgentId: string | undefined;

  constructor(
    onComplete?: OnAgentComplete,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    onStart?: OnAgentStart,
    onCompact?: OnAgentCompact,
    onClose?: OnAgentClose,
  ) {
    this.onComplete = onComplete;
    this.onStart = onStart;
    this.onCompact = onCompact;
    this.onClose = onClose;
    this.maxConcurrent = maxConcurrent;
    // cleanupInterval 删除（见 3c）
  }
```

3b. 删除 10 分钟清理：删掉 `cleanupInterval` 字段、构造里的 `setInterval`、`cleanup()` 方法、`dispose()` 里的 `clearInterval(this.cleanupInterval)`。

3c. `AgentRecord` 需要一个并发计数配对标志（加到 `src/types.ts`）：

```ts
/** True while this record is counted in runningBackground (set at background start, cleared at completion/close). */
countedInBackground?: boolean;
```

3d. `startAgent` 中 background 计数改标志位配对：

```ts
// 原: if (options.isBackground) this.runningBackground++;
if (options.isBackground) {
  record.countedInBackground = true;
  this.runningBackground++;
}
```

`.then` 和 `.catch` 两处正常完成路径里，把 `this.runningBackground--` 替换为：

```ts
if (record.countedInBackground) {
  record.countedInBackground = false;
  this.runningBackground--;
}
```

3e. `.then` 与 `.catch` 两处路径的最前面插入关闭分支（在 `detach()` 之后、正常状态处理之前）：

```ts
.then(({ responseText, session, aborted, steered, failure }) => {
  detach();
  if (record.closing) {
    this.settleClose(record, session);
    return responseText;
  }
  // ... 原有逻辑
})
.catch((err) => {
  detach();
  if (record.closing) {
    this.settleClose(record, undefined, err);
    return "";
  }
  // ... 原有逻辑
})
```

新增私有方法：

```ts
/**
 * Completion-path close settlement. The abort already happened in close();
 * here we either finalize (not viewed) or park as pending-close (viewed —
 * the session stays alive so the user can keep chatting until they leave).
 */
private settleClose(record: AgentRecord, session?: AgentSession, err?: unknown): void {
  if (record.status !== "stopped") record.status = "stopped";
  record.completedAt ??= Date.now();
  if (err) record.error = err instanceof Error ? err.message : String(err);
  if (session) record.session = session;
  if (record.outputCleanup) {
    try { record.outputCleanup(); } catch { /* ignore */ }
    record.outputCleanup = undefined;
  }
  if (record.worktree) {
    try {
      const baseCwd = record.worktree.path; // base repo unknown here; worktree cleanup uses cwd only for git worktree remove
      record.worktreeResult = cleanupWorktree(baseCwd, record.worktree, record.description);
    } catch { /* ignore */ }
  }
  if (this.viewingAgentId === record.id) return; // pending-close — confirmClose finalizes
  this.finalizeClose(record, false);
}

/** Final disposal: release session, drop from the map, emit onClose, rebalance the queue. */
private finalizeClose(record: AgentRecord, wasPending: boolean): void {
  if (record.countedInBackground) {
    record.countedInBackground = false;
    this.runningBackground--;
  }
  try { record.session?.dispose?.(); } catch { /* ignore */ }
  record.session = undefined;
  this.agents.delete(record.id);
  this.drainQueue();
  this.onClose?.(record, wasPending);
}
```

> 注意：worktree 的 baseCwd 在 `startAgent` 里是局部变量。`settleClose` 要做 worktree 清理的话需要把它存到 record 上——在 `startAgent` 创建 worktree 成功后加 `record.worktreeBaseCwd = baseCwd`（`src/types.ts` 的 AgentRecord 加 `worktreeBaseCwd?: string`），`settleClose` 里用 `record.worktreeBaseCwd`。正常完成路径已有的 worktree 清理逻辑不变。

3f. `resume()` 增加关闭分支与 abort 落 stopped（在 `try { await resumeAgent(...) }` 之后的状态赋值处）：

```ts
// 原:
// record.status = failure ? "error" : "completed";
// 改为:
if (record.closing) {
  record.status = "stopped";
  record.completedAt ??= Date.now();
  if (this.viewingAgentId !== record.id) this.finalizeClose(record, false);
  return record;
}
record.status = signal?.aborted ? "stopped" : failure ? "error" : "completed";
```

3g. 公开 API：

```ts
/** Mark the agent the user is currently viewing (SessionView). Close on a viewed agent becomes pending-close. */
setViewingAgent(id: string | undefined): void {
  this.viewingAgentId = id;
}

/**
 * Close agents permanently (LLM-initiated). Running agents are aborted first;
 * agents the user is viewing become pending-close and finalize on confirmClose.
 */
close(ids: string[]): CloseOutcome[] {
  return ids.map((id) => this.closeOne(id));
}

private closeOne(idOrName: string): CloseOutcome {
  const record = this.resolve(idOrName);
  if (!record) return { id: idOrName, result: "not_found" };
  const base = { id: record.id, name: record.name };
  if (record.closing) return { ...base, result: "closing" }; // already pending

  record.closing = true;
  const viewing = this.viewingAgentId === record.id;

  if (record.status === "queued") {
    this.queue = this.queue.filter((q) => q.id !== record.id);
    if (viewing) return { ...base, result: "closing" };
    record.status = "stopped";
    record.completedAt = Date.now();
    this.finalizeClose(record, false);
    return { ...base, result: "closed" };
  }

  if (record.status === "running") {
    // Dual-channel abort: the spawn controller covers the original run;
    // session.abort() covers a resume turn (which the controller no longer governs).
    record.abortController?.abort();
    try { record.session?.abort(); } catch { /* ignore */ }
    return { ...base, result: viewing ? "closing" : "closed" };
    // Finalization happens in the in-flight completion path (settleClose).
  }

  // Ended states (completed/steered/aborted/stopped/error).
  if (viewing) return { ...base, result: "closing" };
  this.finalizeClose(record, false);
  return { ...base, result: "closed" };
}

/** Finalize a pending-close when the user leaves the agent's view. */
confirmClose(id: string): boolean {
  const record = this.agents.get(id);
  if (!record?.closing) return false;
  this.finalizeClose(record, true);
  return true;
}
```

3h. `dispose()` 保持其余逻辑（清 queue、dispose sessions、pruneWorktrees），仅删 `clearInterval(this.cleanupInterval)`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/agent-manager-close.test.ts test/agent-manager.test.ts`
Expected: 全部 passed

---

### Task 4: GroupJoinManager.removeAgent

**Files:**
- Modify: `src/group-join.ts`
- Test: `test/group-join.test.ts`（追加）

**Interfaces:**
- Produces: `GroupJoinManager.removeAgent(agentId: string): void` — Task 5 的 close 工具接线依赖。

- [ ] **Step 1: 写失败测试（追加到 `test/group-join.test.ts`）**

```ts
it("removeAgent drops a closed agent from a pending group; remaining agents still deliver", () => {
  const delivered: { records: AgentRecord[]; partial: boolean }[] = [];
  const gj = new GroupJoinManager((records, partial) => delivered.push({ records, partial }));
  gj.registerGroup("g1", ["a", "b"]);

  gj.removeAgent("a");
  expect(gj.isGrouped("a")).toBe(false);
  expect(gj.isGrouped("b")).toBe(true);

  // b completes → group of one now delivers normally (not held forever).
  const recB = { id: "b", status: "completed" } as AgentRecord;
  expect(gj.onAgentComplete(recB)).toBe("delivered");
  expect(delivered).toHaveLength(1);
  expect(delivered[0].records.map((r) => r.id)).toEqual(["b"]);
});

it("removeAgent on the last member destroys the group silently", () => {
  const delivered: unknown[] = [];
  const gj = new GroupJoinManager(() => delivered.push(1));
  gj.registerGroup("g1", ["a"]);
  gj.onAgentComplete({ id: "a", status: "completed" } as AgentRecord); // held? no — single-member group delivers immediately
  gj.removeAgent("a");
  expect(gj.isGrouped("a")).toBe(false);
});
```

> 注：第二个用例里单成员组在 `onAgentComplete` 时立即 deliver（现有语义），removeAgent 只验证幂等不炸。

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/group-join.test.ts`
Expected: FAIL（removeAgent 不存在）

- [ ] **Step 3: 实现（`src/group-join.ts` 追加方法）**

```ts
/**
 * Remove an agent from any pending group (e.g. it was closed mid-batch).
 * If the remaining members are all complete, delivers them immediately
 * rather than holding forever; an emptied group is destroyed.
 */
removeAgent(agentId: string): void {
  const groupId = this.agentToGroup.get(agentId);
  if (!groupId) return;
  this.agentToGroup.delete(agentId);
  const group = this.groups.get(groupId);
  if (!group || group.delivered) return;

  group.agentIds.delete(agentId);
  group.completedRecords.delete(agentId);

  if (group.agentIds.size === 0) {
    if (group.timeoutHandle) {
      clearTimeout(group.timeoutHandle);
      group.timeoutHandle = undefined;
    }
    this.groups.delete(groupId);
    return;
  }
  if (group.completedRecords.size >= group.agentIds.size) {
    this.deliver(group, false);
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/group-join.test.ts`
Expected: 全部 passed

---

### Task 5: close_subagent / list_subagents 工具 + index.ts 接线

**Files:**
- Modify: `src/agent-runner.ts`（SUBAGENT_TOOL_NAMES）
- Modify: `src/index.ts`（两个新工具、close 接线、name 展示、resolve 替换、Agent 工具描述）
- Test: `test/close-list-tools.test.ts`

**Interfaces:**
- Consumes: `manager.close/resolve`（Task 3）、`groupJoin.removeAgent`（Task 4）
- Produces: `SUBAGENT_TOOL_NAMES.LIST = "list_subagents"`、`SUBAGENT_TOOL_NAMES.CLOSE = "close_subagent"`（Task 8 无依赖；测试依赖）

**改动清单（`src/index.ts`）：**

1. `manager` 构造加第 5 参 onClose → 发 `subagents:closed` 事件 + `cancelNudge` + `groupJoin.removeAgent`：

```ts
const manager = new AgentManager(
  (record) => { /* 现有 onComplete 不变 */ },
  undefined,
  (record) => { /* 现有 onStart 不变 */ },
  (record, info) => { /* 现有 onCompact 不变 */ },
  (record, wasPending) => {
    // Close initiated: cancel any held completion nudge and drop from pending groups.
    cancelNudge(record.id);
    groupJoin.removeAgent(record.id);
    agentActivity.delete(record.id);
    widget.markFinished(record.id);
    fleet.onAgentFinished(record.id);
    widget.update();
    pi.events.emit("subagents:closed", {
      id: record.id,
      name: record.name,
      type: record.type,
      description: record.description,
      status: record.status,
      pending: wasPending,
    });
  },
);
```

> 注意 `cancelNudge`/`groupJoin`/`widget`/`fleet` 都在 manager 构造之后才声明——把 manager 构造移到这些声明之后，或用 `let manager: AgentManager` 先声明后在 `pi.on("session_start")` 之前赋值。选后者时检查所有 `manager.` 引用点在赋值后执行（它们在工具 execute/事件回调里，安全）。推荐直接调整声明顺序：`pendingNudges`/`cancelNudge`/`groupJoin`/`widget`/`fleet` 的声明移到 manager 构造之前（它们互相之间无依赖 manager 的）。

2. 新工具（注册在 steer_subagent 之后）：

```ts
pi.registerTool(defineTool({
  name: SUBAGENT_TOOL_NAMES.LIST,
  label: "List Agents",
  description:
    "List all alive (non-closed) subagents with their name, id, type, status, and stats. " +
    "Use this to see which agents can still be resumed, steered, or closed.",
  promptSnippet: "List alive subagents",
  parameters: Type.Object({}),
  execute: async () => {
    const agents = manager.listAgents();
    if (agents.length === 0) return textResult("No alive subagents.");
    const lines = agents.map((a) => {
      const displayName = getDisplayName(a.type);
      const duration = formatDuration(a.startedAt, a.completedAt);
      const tokens = formatLifetimeTokens(a);
      const parts = [
        `${a.name} (${a.id})`,
        displayName,
        a.status + (a.closing ? " · closing" : ""),
        `"${a.description}"`,
        `${a.toolUses} tools`,
      ];
      if (tokens) parts.push(tokens);
      parts.push(duration);
      return parts.join(" — ");
    });
    return textResult(lines.join("\n"));
  },
}));

pi.registerTool(defineTool({
  name: SUBAGENT_TOOL_NAMES.CLOSE,
  label: "Close Agents",
  description:
    "Permanently close subagents by name or id (batch). Closing frees the session: a closed agent " +
    "can no longer be resumed, steered, or queried. Running agents are aborted first. An agent the " +
    "user is currently viewing enters pending-close and finalizes when they leave its view. " +
    "Make sure you have consumed the agent's result (get_subagent_result) before closing it.",
  promptSnippet: "Permanently close subagents",
  parameters: Type.Object({
    agent_ids: Type.Array(Type.String(), {
      description: "Agent names or ids to close (batch supported).",
      minItems: 1,
    }),
  }),
  execute: async (_toolCallId, params) => {
    const outcomes = manager.close(params.agent_ids);
    const lines = outcomes.map((o) => {
      const label = o.name ?? o.id;
      switch (o.result) {
        case "closed": return `${label}: closed`;
        case "closing": return `${label}: closing (user is viewing; will close when they leave)`;
        default: return `${label}: not found`;
      }
    });
    return textResult(lines.join("\n"));
  },
}));
```

3. `src/agent-runner.ts` 的 SUBAGENT_TOOL_NAMES：

```ts
export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  GET_RESULT: "get_subagent_result",
  STEER: "steer_subagent",
  LIST: "list_subagents",
  CLOSE: "close_subagent",
} as const;
```

4. 三处 `manager.getRecord(params.agent_id)` 换成 `manager.resolve(params.agent_id)`（get_subagent_result、steer_subagent 的 execute，以及 Agent 工具的 `params.resume` 分支里的 `manager.getRecord(params.resume)`/`manager.resume(params.resume, ...)`——`manager.resume` 内部用 `this.agents.get(id)`，把它的签名改为先 `this.resolve(id)`）。

5. 通知与结果文本带 name：

- `formatTaskNotification` 的 `<summary>` 行：
  ```ts
  `<summary>Agent "${escapeXml(record.name)}" (${escapeXml(record.description)}) ${record.status}${getStatusNote(record.status)}</summary>`,
  ```
- 后台 spawn 返回文本加一行：`Name: ${record.name}`（紧跟 `Agent ID: ${id}` 之后）。
- `buildEventData` 加 `name: record.name`。
- `buildNotificationDetails`/`NotificationDetails`（`src/types.ts`）加 `name: string` 字段，自定义通知渲染第一行用 `d.name` 替代或并列 `d.description`：`${icon} ${theme.bold(d.name)} ${theme.fg("dim", d.description)} ${statusText}`。

6. Agent 工具描述里 resume 那条改为：

```
- Use resume with an agent ID or name to continue a previous agent's work — including agents that already finished but were not closed yet. A new (non-resume) Agent call starts a fresh agent with no memory of prior runs, so the prompt must be self-contained.
```

7. `reloadCustomAgents` 等不动。

- [ ] **Step 1: 写失败测试**

```ts
// test/close-list-tools.test.ts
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
const mockSession = () => ({ dispose: vi.fn(), abort: vi.fn() } as any);
const resolvedRun = () =>
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "done", session: mockSession(), aborted: false, steered: false,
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
```

> index.ts 的工具注册本体由存量 e2e/print-mode 测试风格覆盖（Task 10 补 e2e），这里验证关键管道。

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/close-list-tools.test.ts`
Expected: FAIL（SUBAGENT_TOOL_NAMES.LIST 不存在）

- [ ] **Step 3: 按改动清单实现**

- [ ] **Step 4: 跑测试确认通过 + 回归**

Run: `npx vitest run test/close-list-tools.test.ts test/agent-manager-close.test.ts test/agent-manager.test.ts`
Expected: 全部 passed

---

### Task 6: fleet-roster 共享模块 + Fleet List 改造

**Files:**
- Create: `src/ui/fleet-roster.ts`
- Modify: `src/ui/fleet-list.ts`
- Modify: `src/ui/agent-widget.ts`（行标题带 name，小改）
- Test: `test/fleet-roster.test.ts`（新）、`test/fleet-list.test.ts`（改断言）

**Interfaces:**
- Consumes: `AgentRecord.name/closing`（Task 2）
- Produces（Task 8 的 SessionView 内嵌 fleet 栏依赖）:
  - `type FleetEntry = { kind: "main" } | { kind: "agent"; record: AgentRecord }`
  - `agentRecords(manager: AgentManager): AgentRecord[]` — 有 session 的存活 agent，按 startedAt 升序
  - `buildRoster(manager: AgentManager): FleetEntry[]`
  - `statusIcon(record: AgentRecord, theme: Theme): string`
  - `renderFleetBar(opts: { roster: FleetEntry[]; selectedIndex: number; active: boolean; width: number; theme: Theme; activityById: Map<string, AgentActivity>; hint?: string }): string[]`

- [ ] **Step 1: 写失败测试**

```ts
// test/fleet-roster.test.ts
import { describe, expect, it } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import type { AgentRecord } from "../src/types.js";
import { agentRecords, buildRoster, renderFleetBar, statusIcon } from "../src/ui/fleet-roster.js";

const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => `*${s}*` };
const FAKE_SESSION = { subscribe: () => () => {}, messages: [] };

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

  it("sorts by startedAt ascending and puts main first in the roster", () => {
    const older = makeRecord({ id: "o", startedAt: 1000 });
    const newer = makeRecord({ id: "n", startedAt: 2000 });
    const roster = buildRoster(fakeManager([newer, older]));
    expect(roster[0].kind).toBe("main");
    expect((roster[1] as any).record.id).toBe("o");
  });

  it("statusIcon maps states; closing adds a marker in rows", () => {
    const running = makeRecord({ status: "running" });
    expect(statusIcon(running, theme)).toContain("●");
    expect(statusIcon(makeRecord({ status: "completed" }), theme)).toContain("✓");
    expect(statusIcon(makeRecord({ status: "error" }), theme)).toContain("✗");
    const bar = renderFleetBar({
      roster: buildRoster(fakeManager([makeRecord({ closing: true, status: "stopped" })])),
      selectedIndex: 0,
      active: false,
      width: 100,
      theme,
      activityById: new Map(),
    });
    expect(bar.join("\n")).toContain("brave-otter");
    expect(bar.join("\n")).toContain("closing");
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/fleet-roster.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `src/ui/fleet-roster.ts`**

```ts
/**
 * fleet-roster.ts — Shared roster model + fleet bar rendering.
 *
 * Used by both the below-editor FleetList (main TUI) and the fleet bar
 * embedded in SessionView. Roster: `main` first, then every alive agent
 * that has a session (running, queued-and-started, ended, closing),
 * earliest-launched first. Closed agents are removed from the manager and
 * therefore simply absent.
 */

import type { AgentManager } from "../agent-manager.js";
import type { AgentRecord } from "../types.js";
import { getLifetimeTotal } from "../usage.js";
import { type AgentActivity, getDisplayName, type Theme } from "./agent-widget.js";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type FleetEntry = { kind: "main" } | { kind: "agent"; record: AgentRecord };

/** Max agent rows shown at once; extras collapse into "↑/↓ N more" indicators. */
export const MAX_AGENT_ROWS = 5;

/** Alive, viewable agents (have a session), earliest-launched first. */
export function agentRecords(manager: AgentManager): AgentRecord[] {
  return manager
    .listAgents()
    .filter((a) => a.session)
    .sort((a, b) => a.startedAt - b.startedAt);
}

export function buildRoster(manager: AgentManager): FleetEntry[] {
  return [{ kind: "main" }, ...agentRecords(manager).map((record) => ({ kind: "agent" as const, record }))];
}

export function statusIcon(record: AgentRecord, theme: Theme): string {
  if (record.closing) return theme.fg("warning", "◍");
  switch (record.status) {
    case "running": return theme.fg("accent", "●");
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
}

/** Render the shared fleet bar rows (hint + main + windowed agent rows). */
export function renderFleetBar(opts: FleetBarOptions): string[] {
  const { roster, active, width, theme, activityById } = opts;
  const agents = roster.slice(1).filter((e): e is Extract<FleetEntry, { kind: "agent" }> => e.kind === "agent");
  const sel = Math.min(opts.selectedIndex, agents.length);

  const hint = active
    ? "↑↓ select · enter switch · esc back"
    : "esc interrupt · ←/↓ agents";
  const lines: string[] = [];
  lines.push(truncateToWidth("  " + theme.fg("dim", hint), width));
  lines.push("");
  lines.push(truncateToWidth(`  ${bullet(0, sel, theme)} main`, width));

  const visible = Math.min(MAX_AGENT_ROWS, agents.length);
  const selAgent = Math.max(0, sel - 1);
  const start = selAgent < visible ? 0 : selAgent - visible + 1;
  const hiddenBelow = agents.length - (start + visible);

  if (start > 0) lines.push(rightAlign("", theme.fg("dim", `↑ ${start} more`), width));
  for (let a = start; a < start + visible; a++) {
    lines.push(renderAgentRow(a + 1, sel, agents[a].record, width, theme, activityById));
  }
  if (hiddenBelow > 0) lines.push(rightAlign("", theme.fg("dim", `↓ ${hiddenBelow} more`), width));
  return lines;
}

function bullet(rosterIndex: number, sel: number, theme: Theme): string {
  return rosterIndex === sel ? theme.fg("accent", "⏺") : theme.fg("dim", "◯");
}

function renderAgentRow(
  rosterIndex: number,
  sel: number,
  record: AgentRecord,
  width: number,
  theme: Theme,
  activityById: Map<string, AgentActivity>,
): string {
  const closingTag = record.closing ? theme.fg("warning", " · closing") : "";
  const left =
    `  ${bullet(rosterIndex, sel, theme)} ${statusIcon(record, theme)} ${theme.fg("muted", record.name)}` +
    `  ${record.description}${closingTag}  ${theme.fg("dim", `(${getDisplayName(record.type})`)}`;
  const tokens = getLifetimeTotal(activityById.get(record.id)?.lifetimeUsage ?? record.lifetimeUsage);
  const elapsedMs = (record.completedAt ?? Date.now()) - record.startedAt;
  const right = theme.fg("dim", `${formatFleetElapsed(elapsedMs)} · ${formatFleetTokens(tokens)}`);
  return rightAlign(left, right, width);
}
```

`src/ui/fleet-list.ts` 改造：
- 删 `FINISHED_LINGER_MS` 与本地 `agentRecords()`/`renderBar()`/`renderAgentRow()`/`bullet()`/`rightAlign()`/`formatFleetElapsed`/`formatFleetTokens`（移入 roster 模块；`formatFleetElapsed`/`formatFleetTokens` 从 roster re-export 保持现有测试导入兼容——检查 `test/fleet-list.test.ts` 的导入，改成从 `fleet-roster.js` 导入或 re-export）。
- `agentRecords()` 方法体换成 `agentRecordsFromRoster(this.manager)`（import 共享函数）。
- `renderBar` 调 `renderFleetBar({ roster: this.roster(), selectedIndex, active, width, theme, activityById: this.agentActivity })`。
- roster() 用 `buildRoster(this.manager)`。
- 保留：按键激活/导航逻辑、`update()` widget 注册、`ensureTimer`、openSelected 的 viewer 打开（Task 9 才换成 SessionView）。
- 顶部加一行 re-export 保持现有测试导入兼容：`export { formatFleetElapsed, formatFleetTokens } from "./fleet-roster.js";`

`src/ui/agent-widget.ts` 小改：widget 行标题处把 `getDisplayName(record.type)` 之后加 name——找到渲染 agent 行的位置（`formatAgentLine`/类似函数），将标题改为 `${record.name} · ${getDisplayName(type)}`。如果该行只用 description，则在 description 前加 `record.name`。

- [ ] **Step 4: 跑测试确认通过 + 回归**

Run: `npx vitest run test/fleet-roster.test.ts test/fleet-list.test.ts test/agent-widget.test.ts`
Expected: 全部 passed（fleet-list 测试若断言旧 hint 文案/roster 行为，按新行为更新断言——ended agent 保留、行内含 name）

---

### Task 7: `src/ui/transcript.ts` — pi 原生组件 transcript

**Files:**
- Create: `src/ui/transcript.ts`
- Test: `test/transcript.test.ts`

**Interfaces:**
- Consumes: `AgentRecord`（Task 2）
- Produces（Task 8 依赖）:
  - `class SubagentTranscript`
  - `bind(record: AgentRecord): void` / `unbind(): void`
  - `render(width: number, height: number): string[]`
  - `scrollLines(delta: number): void` / `scrollPages(pages: number): void`
  - `readonly atBottom: boolean`
  - `pendingSteering: number`、`pendingFollowUp: number`（来自 `queue_update` 事件）

**实现依据：** 接线逻辑照搬 `/tmp/pi-src/packages/coding-agent/src/modes/interactive/interactive-mode.ts` 的 `subscribeToAgent`（message_start/update/end、tool_execution_start/update/end）与 `renderSessionItems`（历史重建时 assistant 的 toolCall 内容建 ToolExecutionComponent、toolResult 按 toolCallId 配对）。

- [ ] **Step 1: 写失败测试**

```ts
// test/transcript.test.ts
import { beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../src/types.js";
import { SubagentTranscript } from "../src/ui/transcript.js";

beforeAll(() => {
  initTheme();
});

type SessionListener = (event: any) => void;

function mockSession(messages: any[] = []) {
  const listeners = new Set<SessionListener>();
  return {
    messages,
    subscribe: vi.fn((l: SessionListener) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }),
    emit: (event: any) => listeners.forEach((l) => l(event)),
    getToolDefinition: () => undefined,
    dispose: vi.fn(),
  };
}

function mockRecord(session: any, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "t1",
    name: "brave-otter",
    type: "general-purpose",
    description: "test",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    session: session as AgentSession,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  } as AgentRecord;
}

const tui = { requestRender: vi.fn(), terminal: { columns: 100, rows: 40 } } as any;

describe("SubagentTranscript", () => {
  it("rebuilds history from session messages on bind", () => {
    const session = mockSession([
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "world" }] },
    ]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));
    const lines = tr.render(100, 40);
    expect(lines.join("\n")).toContain("hello");
    expect(lines.join("\n")).toContain("world");
  });

  it("streams assistant text live via message events", () => {
    const session = mockSession([]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));

    session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    session.emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "thinking out loud" }] },
      assistantMessageEvent: { type: "text_delta", delta: "thinking out loud" },
    });
    expect(tr.render(100, 40).join("\n")).toContain("thinking out loud");
  });

  it("tracks queued steering/followUp counts from queue_update events", () => {
    const session = mockSession([]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));
    session.emit({ type: "queue_update", steering: ["s1"], followUp: ["f1", "f2"] });
    expect(tr.pendingSteering).toBe(1);
    expect(tr.pendingFollowUp).toBe(2);
  });

  it("auto-follows bottom and supports scrolling up with floor/ceiling clamps", () => {
    const messages: any[] = [];
    for (let i = 0; i < 50; i++) messages.push({ role: "user", content: `line ${i}` });
    const session = mockSession(messages);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));

    const height = 10;
    expect(tr.atBottom).toBe(true);
    tr.scrollLines(-20);
    expect(tr.atBottom).toBe(false);
    tr.scrollLines(9999);
    expect(tr.atBottom).toBe(true);
    tr.scrollPages(-1);
    expect(tr.atBottom).toBe(false);
  });

  it("unbind stops reacting to session events", () => {
    const session = mockSession([]);
    const tr = new SubagentTranscript(tui, "/tmp");
    tr.bind(mockRecord(session));
    tr.unbind();
    session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    session.emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "late" }] },
      assistantMessageEvent: { type: "text_delta", delta: "late" },
    });
    expect(tr.render(100, 40).join("\n")).not.toContain("late");
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/transcript.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `src/ui/transcript.ts`**

```ts
/**
 * transcript.ts — Live transcript of a subagent session, rendered with pi's
 * own chat components (AssistantMessageComponent, ToolExecutionComponent, …).
 *
 * Wiring mirrors interactive-mode.ts: history rebuild follows
 * renderSessionItems (toolResult matched to toolCall components by id);
 * live streaming follows subscribeToAgent (message_start/update/end +
 * tool_execution_start/update/end). The render output is a fixed-height
 * window over the concatenated component lines, with auto-follow at bottom.
 */

import {
  AssistantMessageComponent,
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { Container, type TUI } from "@earendil-works/pi-tui";
import { extractText } from "../context.js";
import type { AgentRecord } from "../types.js";

type SessionMessage = AgentSession["messages"][number];
type Truncation = Parameters<BashExecutionComponent["setComplete"]>[2];

export class SubagentTranscript {
  private container = new Container();
  private pendingTools = new Map<string, ToolExecutionComponent>();
  private streamingComponent: AssistantMessageComponent | undefined;
  private unsubscribe: (() => void) | undefined;
  private scrollOffset = 0;
  private autoFollow = true;
  private lastViewportHeight = 0;
  private queuedSteering = 0;
  private queuedFollowUp = 0;

  constructor(
    private tui: TUI,
    private cwd: string,
  ) {}

  get atBottom(): boolean {
    return this.autoFollow;
  }

  get pendingSteering(): number {
    return this.queuedSteering;
  }

  get pendingFollowUp(): number {
    return this.queuedFollowUp;
  }

  /** Rebuild from the record's session history and subscribe for live updates. */
  bind(record: AgentRecord): void {
    this.unbind();
    this.lastRecord = record;
    this.container = new Container();
    this.pendingTools.clear();
    this.streamingComponent = undefined;
    this.scrollOffset = 0;
    this.autoFollow = true;
    this.queuedSteering = 0;
    this.queuedFollowUp = 0;

    const session = record.session;
    if (!session) return;

    const renderedPending = new Map<string, ToolExecutionComponent>();
    for (const message of session.messages) {
      if (message.role === "assistant") {
        this.addMessage(message);
        for (const content of message.content) {
          if (content.type !== "toolCall") continue;
          const component = this.createToolComponent(content.name, content.id, content.arguments);
          if (message.stopReason === "aborted" || message.stopReason === "error") {
            const errorMessage =
              message.stopReason === "aborted"
                ? "Operation aborted"
                : ((message as { errorMessage?: string }).errorMessage ?? "Error");
            component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
          } else {
            renderedPending.set(content.id, component);
          }
        }
      } else if (message.role === "toolResult") {
        const component = renderedPending.get(message.toolCallId);
        if (component) {
          component.updateResult(message as never);
          renderedPending.delete(message.toolCallId);
        }
      } else {
        this.addMessage(message);
      }
    }
    // Tools with no result yet (still running) stay live-wired.
    for (const [id, component] of renderedPending) this.pendingTools.set(id, component);

    this.unsubscribe = session.subscribe((event: AgentSessionEvent) => this.onSessionEvent(event));
  }

  unbind(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  // ---- Live event wiring (mirrors interactive-mode subscribeToAgent) ----

  private onSessionEvent(event: AgentSessionEvent): void {
    switch (event.type) {
      case "message_start": {
        const message = event.message;
        if (message.role === "assistant") {
          this.streamingComponent = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), "Thinking...", 1);
          this.container.addChild(this.streamingComponent);
          this.streamingComponent.updateContent(message);
        } else {
          this.addMessage(message);
        }
        break;
      }
      case "message_update": {
        if (this.streamingComponent && event.message.role === "assistant") {
          this.streamingComponent.updateContent(event.message);
          for (const content of event.message.content) {
            if (content.type !== "toolCall") continue;
            const existing = this.pendingTools.get(content.id);
            if (existing) existing.updateArgs(content.arguments);
            else this.createToolComponent(content.name, content.id, content.arguments);
          }
        }
        break;
      }
      case "message_end": {
        if (this.streamingComponent && event.message.role === "assistant") {
          this.streamingComponent.updateContent(event.message);
          for (const [, component] of this.pendingTools) component.setArgsComplete();
          this.streamingComponent = undefined;
        }
        break;
      }
      case "tool_execution_start": {
        let component = this.pendingTools.get(event.toolCallId);
        if (!component) component = this.createToolComponent(event.toolName, event.toolCallId, event.args);
        component.markExecutionStarted();
        break;
      }
      case "tool_execution_update": {
        this.pendingTools.get(event.toolCallId)?.updateResult({ ...event.partialResult, isError: false } as never, true);
        break;
      }
      case "tool_execution_end": {
        const component = this.pendingTools.get(event.toolCallId);
        if (component) {
          component.updateResult({ ...event.result, isError: event.isError } as never);
          this.pendingTools.delete(event.toolCallId);
        }
        break;
      }
      case "queue_update": {
        this.queuedSteering = event.steering.length;
        this.queuedFollowUp = event.followUp.length;
        break;
      }
      case "compaction_end": {
        // Rebuild from the compacted message list (same strategy as pi's resume render).
        if (!event.aborted && event.result) {
          const record = this.lastRecord;
          if (record) this.bind(record);
        }
        break;
      }
    }
    this.tui.requestRender();
  }

  private lastRecord: AgentRecord | undefined;

  private createToolComponent(name: string, id: string, args: unknown): ToolExecutionComponent {
    const component = new ToolExecutionComponent(
      name,
      id,
      args,
      { showImages: true },
      this.lastRecord?.session?.getToolDefinition?.(name),
      this.tui,
      this.cwd,
    );
    this.container.addChild(component);
    this.pendingTools.set(id, component);
    return component;
  }

  /** Mirror of interactive-mode's addMessageToChat branches. */
  private addMessage(message: SessionMessage): void {
    switch (message.role) {
      case "user": {
        const text = typeof message.content === "string" ? message.content : extractText(message.content);
        if (text.trim()) this.container.addChild(new UserMessageComponent(text, getMarkdownTheme(), 1));
        break;
      }
      case "assistant": {
        this.container.addChild(new AssistantMessageComponent(message, false, getMarkdownTheme(), "Thinking...", 1));
        break;
      }
      case "bashExecution": {
        const bash = message as never as {
          command: string; excludeFromContext?: boolean; output?: string;
          exitCode?: number; cancelled?: boolean; truncated?: boolean; fullOutputPath?: string;
        };
        const component = new BashExecutionComponent(bash.command, this.tui, bash.excludeFromContext);
        if (bash.output) component.appendOutput(bash.output);
        component.setComplete(
          bash.exitCode,
          bash.cancelled,
          bash.truncated ? ({ truncated: true } as Truncation) : undefined,
          bash.fullOutputPath,
        );
        this.container.addChild(component);
        break;
      }
      case "compactionSummary": {
        this.container.addChild(new CompactionSummaryMessageComponent(message as never, getMarkdownTheme()));
        break;
      }
      case "branchSummary": {
        this.container.addChild(new BranchSummaryMessageComponent(message as never, getMarkdownTheme()));
        break;
      }
      case "custom": {
        const custom = message as never as { customType: string; display?: boolean };
        if (custom.display) {
          const renderer = this.lastRecord?.session?.extensionRunner?.getMessageRenderer?.(custom.customType);
          this.container.addChild(new CustomMessageComponent(message as never, renderer, getMarkdownTheme()));
        }
        break;
      }
      default:
        break; // toolResult handled by caller pairing logic
    }
  }

  // ---- Viewport ----

  scrollLines(delta: number): void {
    this.scrollOffset = Math.max(0, this.scrollOffset + delta);
    this.autoFollow = false;
    this.tui.requestRender();
  }

  scrollPages(pages: number): void {
    const step = Math.max(1, this.lastViewportHeight);
    this.scrollLines(pages * step);
  }

  render(width: number, height: number): string[] {
    this.lastViewportHeight = height;
    const all = this.container.render(width);
    const maxScroll = Math.max(0, all.length - height);
    if (this.autoFollow) this.scrollOffset = maxScroll;
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    this.autoFollow = this.scrollOffset >= maxScroll;
    const visible = all.slice(this.scrollOffset, this.scrollOffset + height);
    while (visible.length < height) visible.push("");
    return visible;
  }
}
```

> 注意：`bind` 首行赋值 `this.lastRecord = record`（compaction 重建与工具定义查询依赖）。`record.session.extensionRunner.getMessageRenderer` 与 `getToolDefinition` 是 AgentSession 的公开成员（已在 pi 源码验证：`get extensionRunner()` 在 agent-session.ts:3325，`getToolDefinition` 被 interactive-mode 使用）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/transcript.test.ts`
Expected: 5 passed。若 pi 组件渲染行为与断言有出入（如 UserMessageComponent 的输出包装），以实际渲染内容为准修正断言，不改组件用法。

---

### Task 8: `src/ui/session-view.ts` — 全屏 SessionView

**Files:**
- Create: `src/ui/session-view.ts`
- Modify: `package.json`（peerDependencies → `>=0.81.1`）
- Test: `test/session-view.test.ts`

**Interfaces:**
- Consumes: `SubagentTranscript`（Task 7）、`buildRoster/renderFleetBar`（Task 6）、`manager.resume/abort/setViewingAgent/confirmClose`（Task 3）
- Produces（Task 9 依赖）:
  - `openSessionView(deps: SessionViewDeps): Promise<void>`
  - `interface SessionViewDeps { ui: SessionViewUI; manager: AgentManager; agentActivity: Map<string, AgentActivity>; record: AgentRecord; getCtx(): { shutdown(): void } | undefined }`
  - `interface SessionViewUI { custom<T>(factory: ..., options?: ...): Promise<T>; notify(message: string, type?: "info" | "warning" | "error"): void }`（FleetUICtx 与 ExtensionCommandContext["ui"] 都结构兼容）

**布局（每帧 render(width) 返回恰好 `tui.terminal.rows` 行，全宽铺满遮盖底层主 TUI）：**

```
header  2 行（name · type · status icon · description / stats · closing · queued）
transcript viewport  rows - header - editorHeight - fleetBarHeight 行
editor  CustomEditor.render(width) 的实际行数
fleet bar  renderFleetBar(...) 的行数（≤ 9）
```

- [ ] **Step 1: 写失败测试**

```ts
// test/session-view.test.ts
import { beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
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
    subscribe: vi.fn((l: (e: any) => void) => { listeners.add(l); return () => listeners.delete(l); }),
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
    resume: vi.fn(async (id: string) => records.find((r) => r.id === id)),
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
    view.handleInput(UP);   // selection to main (index 0)
    view.handleInput(ENTER);
    expect(done).toHaveBeenCalled();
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
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/session-view.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `src/ui/session-view.ts`**

```ts
/**
 * session-view.ts — Full-screen subagent session view.
 *
 * An overlay component that mirrors the main TUI: pi-native transcript on
 * top, pi's CustomEditor at the bottom, and the shared fleet bar below it.
 * Selecting an agent in the fleet bar rebinds the view in place (no close/
 * reopen); selecting `main` closes the overlay back to the main TUI.
 *
 * Message routing: running → followUp queue; queued → pendingSteers;
 * ended → resume-style user turn (manager.resume with a per-turn
 * AbortController). Esc interrupts the current run (manager.abort for the
 * original run, turn controller for user turns). Ctrl+D on an empty editor
 * shuts pi down, same as the main TUI.
 */

import { CustomEditor, getSelectListTheme, type AgentSession } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Key, matchesKey, truncateToWidth, type Component, type EditorTheme, type KeybindingsManager, type Theme, type TUI } from "@earendil-works/pi-tui";
import type { AgentManager } from "../agent-manager.js";
import type { AgentRecord } from "../types.js";
import { getLifetimeTotal, getSessionContextPercent } from "../usage.js";
import { formatDuration, formatTokens, getDisplayName, type AgentActivity } from "./agent-widget.js";
import { buildRoster, renderFleetBar, statusIcon, type FleetEntry } from "./fleet-roster.js";
import { SubagentTranscript } from "./transcript.js";

const HEADER_LINES = 2;

export interface SessionViewUI {
  custom<T>(
    factory: (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (result: T) => void) => Component & { dispose?(): void },
    options?: { overlay?: boolean; overlayOptions?: unknown },
  ): Promise<T>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface SessionViewDeps {
  ui: SessionViewUI;
  manager: AgentManager;
  agentActivity: Map<string, AgentActivity>;
  record: AgentRecord;
  /** Pi context for shutdown (Ctrl+D). Undefined-safe. */
  getCtx(): { shutdown(): void } | undefined;
}

/** Open the full-screen session view as an overlay. Resolves when the user returns to main. */
export function openSessionView(deps: SessionViewDeps): Promise<void> {
  return deps.ui.custom<undefined>(
    (tui, theme, keybindings, done) =>
      new SessionView(tui, theme, keybindings, deps.manager, deps.agentActivity, deps.record, deps.getCtx, done),
    { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
  );
}

export class SessionView implements Component {
  private transcript: SubagentTranscript;
  private editor: CustomEditor;
  private current: AgentRecord;
  private navActive = false;
  private selectedIndex = 0;
  private turnAbort: AbortController | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private tui: TUI,
    private theme: Theme,
    private keybindings: KeybindingsManager,
    private manager: AgentManager,
    private agentActivity: Map<string, AgentActivity>,
    initial: AgentRecord,
    private getCtx: () => { shutdown(): void } | undefined,
    private done: (result: undefined) => void,
  ) {
    this.current = initial;
    this.transcript = new SubagentTranscript(tui, this.cwdOf(initial));

    const editorTheme: EditorTheme = {
      borderColor: (text: string) => theme.fg("borderMuted", text),
      selectList: getSelectListTheme(),
    };
    this.editor = new CustomEditor(tui, editorTheme, keybindings, {});
    this.editor.focused = true;
    this.editor.onSubmit = (text: string) => this.submitText(text);
    this.editor.onEscape = () => this.interrupt();
    this.editor.onCtrlD = () => {
      if (this.editor.getText().trim() === "") this.getCtx()?.shutdown();
    };

    this.bindCurrent(initial);
    this.tickTimer = setInterval(() => this.tui.requestRender(), 200);
  }

  dispose(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.transcript.unbind();
    this.manager.setViewingAgent(undefined);
    if (this.current.closing) this.manager.confirmClose(this.current.id);
  }

  // ---- Session binding ----

  private cwdOf(record: AgentRecord): string {
    return record.session?.cwd ?? process.cwd();
  }

  private bindCurrent(record: AgentRecord): void {
    this.current = record;
    this.manager.setViewingAgent(record.id);
    this.transcript.bind(record);
    this.selectedIndex = Math.max(0, this.rosterEntries().findIndex((e) => e.kind === "agent" && e.record.id === record.id));
    this.tui.requestRender();
  }

  private leaveCurrent(next: (() => void) | undefined): void {
    const leaving = this.current;
    this.transcript.unbind();
    if (leaving.closing) this.manager.confirmClose(leaving.id);
    if (next) next();
  }

  private rosterEntries(): FleetEntry[] {
    return buildRoster(this.manager);
  }

  // ---- Input ----

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    if (this.navActive) {
      if (matchesKey(data, "escape")) {
        this.navActive = false;
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "up")) {
        this.selectedIndex = Math.max(0, this.selectedIndex - 1);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "down")) {
        this.selectedIndex = Math.min(this.rosterEntries().length - 1, this.selectedIndex + 1);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        this.switchToSelected();
        return;
      }
      // Any other key exits nav and flows to the editor.
      this.navActive = false;
    }

    // Activate nav: ↓ or ← at an empty editor (mirrors the main FleetList).
    if ((matchesKey(data, "down") || matchesKey(data, "left")) && this.editor.getText() === "") {
      this.navActive = true;
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "pageUp")) { this.transcript.scrollPages(-1); return; }
    if (matchesKey(data, "pageDown")) { this.transcript.scrollPages(1); return; }
    if (matchesKey(data, "shift+up")) { this.transcript.scrollLines(-1); return; }
    if (matchesKey(data, "shift+down")) { this.transcript.scrollLines(1); return; }

    this.editor.handleInput(data);
  }

  private switchToSelected(): void {
    const entry = this.rosterEntries()[this.selectedIndex];
    this.navActive = false;
    if (!entry || entry.kind === "main") {
      this.leaveCurrent(undefined);
      this.done(undefined);
      return;
    }
    const next = entry.record;
    if (next.id === this.current.id) {
      this.tui.requestRender();
      return;
    }
    this.leaveCurrent(() => this.bindCurrent(next));
  }

  // ---- Messaging ----

  /** Public for tests; also the editor's onSubmit. */
  submitText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const record = this.current;
    this.editor.setText("");

    if (record.status === "running") {
      void record.session?.followUp(trimmed).catch(() => {});
    } else if (record.status === "queued") {
      (record.pendingSteers ??= []).push(trimmed);
    } else {
      // Ended → resume-style user turn with our own abort channel.
      this.turnAbort = new AbortController();
      const controller = this.turnAbort;
      void this.manager.resume(record.id, trimmed, controller.signal).then(() => {
        if (this.turnAbort === controller) this.turnAbort = undefined;
        this.tui.requestRender();
      });
    }
    this.tui.requestRender();
  }

  private interrupt(): void {
    if (this.turnAbort) {
      this.turnAbort.abort();
      this.turnAbort = undefined;
      return;
    }
    const record = this.current;
    if (record.status === "running" || record.status === "queued") {
      this.manager.abort(record.id);
    }
  }

  // ---- Render ----

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    const editorLines = this.editor.render(width);
    const fleetLines = renderFleetBar({
      roster: this.rosterEntries(),
      selectedIndex: this.selectedIndex,
      active: this.navActive,
      width,
      theme: this.theme,
      activityById: this.agentActivity,
    });
    const viewportHeight = Math.max(1, rows - HEADER_LINES - editorLines.length - fleetLines.length);

    const lines: string[] = [];
    lines.push(...this.renderHeader(width));
    lines.push(...this.transcript.render(width, viewportHeight));
    lines.push(...editorLines);
    lines.push(...fleetLines);

    // Cover the full screen so the main TUI never shows through.
    while (lines.length < rows) lines.push("");
    return lines.slice(0, rows).map((l) => truncateToWidth(l, width));
  }

  invalidate(): void { /* components manage their own caches */ }

  private renderHeader(width: number): string[] {
    const record = this.current;
    const theme = this.theme;
    const icon = statusIcon(record, theme);
    const closing = record.closing ? theme.fg("warning", " · closing — will close when you leave") : "";
    const line1 = truncateToWidth(
      ` ${icon} ${theme.bold(record.name)} ${theme.fg("dim", `(${getDisplayName(record.type})`)} ${theme.fg("dim", "·")} ${record.description}${closing}`,
      width,
    );

    const parts: string[] = [];
    const activity = this.agentActivity.get(record.id);
    if (activity) parts.push(`${activity.turnCount} turns`);
    parts.push(`${record.toolUses} tools`);
    const tokens = getLifetimeTotal(activity?.lifetimeUsage ?? record.lifetimeUsage);
    if (tokens > 0) parts.push(formatTokens(tokens));
    const percent = getSessionContextPercent(record.session as never);
    if (percent !== null) parts.push(`ctx ${Math.round(percent)}%`);
    parts.push(formatDuration(record.startedAt, record.completedAt));
    const queued = this.transcript.pendingFollowUp + this.transcript.pendingSteering;
    if (queued > 0) parts.push(theme.fg("dim", `${queued} queued`));
    const line2 = truncateToWidth(" " + theme.fg("dim", parts.join(" · ")), width);
    return [line1, line2];
  }
}
```

> 实现注意：
> - `AgentSession` 上读取 cwd 的字段名以 `agent-session.d.ts` 为准（可能为 `session.cwd`）；若无公开字段，`cwdOf` 退化为 `process.cwd()`——subagent 的 cwd 与主会话一致的情况占绝大多数。
> - `CustomEditor` 的 `onSubmit`/`onEscape`/`onCtrlD` 字段已在 pi 源码确认存在（custom-editor.ts）。`getText`/`setText`/`focused` 在 pi-tui Editor 上。
> - `record.session.followUp` 返回 Promise——`void ... .catch(() => {})`。
> - `Key.enter` 从 pi-tui 导入（fleet-list.ts 现有用法一致）。
> - `formatDuration`/`formatTokens` 从 agent-widget.js 导入（已导出）。
> - `package.json`：`peerDependencies` 三个包改为 `>=0.81.1`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/session-view.test.ts`
Expected: 6 passed

---

### Task 9: 接线 SessionView + 删除 ConversationViewer

**Files:**
- Modify: `src/ui/fleet-list.ts`（openSelected → openSessionView；守卫改名）
- Modify: `src/index.ts`（/agents 菜单 viewAgentConversation → openSessionView；传 getCtx）
- Delete: `src/ui/conversation-viewer.ts`、`src/ui/viewer-keys.ts`、`test/conversation-viewer.test.ts`、`test/conversation-viewer-keybindings.test.ts`
- Test: `test/fleet-list.test.ts`、`test/fleet-wiring.test.ts`（改断言）

**Interfaces:**
- Consumes: `openSessionView`（Task 8）

- [ ] **Step 1: 改测试（先红）**

`test/fleet-list.test.ts` / `test/fleet-wiring.test.ts` 中断言"Enter 打开 ConversationViewer overlay"的用例，改为断言：Enter 后 `manager.setViewingAgent` 被以该 agent id 调用（SessionView 已打开并绑定）；overlay 关闭后 `setViewingAgent(undefined)`。harness 里原先捕获 overlay component 的逻辑保留（SessionView 也是 overlay component）。

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/fleet-list.test.ts test/fleet-wiring.test.ts`
Expected: FAIL（尚未接线）

- [ ] **Step 3: 实现**

`src/ui/fleet-list.ts`：
- `openSelected()` 中删除 ConversationViewer 的 `ui.custom(...)` 调用，改为：

```ts
private openSelected(): void {
  const entry = this.roster()[this.selectedIndex];
  if (!entry || entry.kind === "main") {
    this.deactivate();
    return;
  }
  const record = entry.record;
  if (!this.ui) return;
  if (!record.session) {
    this.ui.notify(`Agent is ${record.status} — no session available.`, "info");
    return;
  }
  this.deactivate();
  this.sessionViewOpen = true;
  void openSessionView({
    ui: this.ui,
    manager: this.manager,
    agentActivity: this.agentActivity,
    record,
    getCtx: this.getCtx,
  }).then(() => { this.sessionViewOpen = false; this.update(); },
          () => { this.sessionViewOpen = false; this.update(); });
}
```

- `viewerClose`/`viewingAgentId`/`clearViewer` 字段与逻辑删除，换成 `private sessionViewOpen = false;`；`handleKey` 的守卫 `if (this.viewerClose) return undefined;` 改为 `if (this.sessionViewOpen) return undefined;`。
- `dispose()` 里删 `viewerClose` 相关清理。
- 构造函数加 `private getCtx: () => { shutdown(): void } | undefined`（FleetList 构造签名变更 → `src/index.ts` 的 `new FleetList(manager, agentActivity)` 改为 `new FleetList(manager, agentActivity, () => currentCtx)`）。
- `FleetUICtx` 接口保持（custom 已在其中）。

`src/index.ts`：
- `viewAgentConversation` 删除 ConversationViewer 的动态 import 与调用，改为：

```ts
async function viewAgentConversation(ctx: ExtensionCommandContext, record: AgentRecord) {
  if (!record.session) {
    ctx.ui.notify(`Agent is ${record.status === "queued" ? "queued" : "expired"} — no session available.`, "info");
    return;
  }
  await openSessionView({
    ui: ctx.ui,
    manager,
    agentActivity,
    record,
    getCtx: () => currentCtx,
  });
}
```

- 顶部 import：`import { openSessionView } from "./ui/session-view.js";`，删 `VIEWPORT_HEIGHT_PCT` 相关引用。
- 删四个文件。

- [ ] **Step 4: 跑测试确认通过 + 回归**

Run: `npx vitest run test/fleet-list.test.ts test/fleet-wiring.test.ts`
Expected: 全部 passed

---

### Task 10: 存量测试收敛 + 文档 + 全量检查

**Files:**
- Modify: `test/clear-completed-wiring.test.ts`（语义收敛）
- Modify: `test/subagents-print-mode-e2e.test.ts` 或新增 `test/close-list-e2e.test.ts`（print-mode e2e 覆盖 close/list）
- Modify: `README.md`（功能列表、工具清单、close 生命周期、SessionView 说明）
- Modify: `CHANGELOG.md`（`## [Unreleased]` 新增条目）

- [ ] **Step 1: clear-completed-wiring 语义更新**

该文件验证 `session_start`/`session_before_switch` 时 `clearCompleted` 的行为。新语义：ended 记录不再被 10 分钟定时器清理，仅 session 切换/shutdown 全量清理。跑一遍看哪些断言失败，按新语义重写（核心保留：session 切换后旧记录不残留；未消费结果的记录在切换时被清理由 dispose 路径保证）。

- [ ] **Step 2: e2e 覆盖**

参照 `test/subagents-print-mode-e2e.test.ts` 的 faux provider 模式，新增 print-mode e2e：
1. spawn 后台 agent → 完成后 `list_subagents` 输出包含该 agent 的 name 与 status。
2. `close_subagent` 用 name 关闭 → 输出 `closed`；随后 `get_subagent_result` 同名 → `Agent not found`。

运行：`npx vitest run test/close-list-e2e.test.ts`

- [ ] **Step 3: README + CHANGELOG**

README：
- Tools 清单加 `list_subagents` / `close_subagent`（含批量、name/id 解析、pending-close 语义）。
- "Conversation Viewer" 相关描述替换为 SessionView（全屏切换、直接对话、Esc 中断、fleet 栏切换）。
- 生命周期章节：ended 保留直到 close；session 切换/重启全量清理。

CHANGELOG（`## [Unreleased]`，遵循现有密度与格式，Added/Changed/Removed 分类）：
- Added: SessionView 全屏会话视图（pi 原生组件渲染，直接对话，fleet 栏切换）。
- Added: `close_subagent`（批量、pending-close）与 `list_subagents` 工具。
- Added: subagent 随机易记命名（name 可在所有工具中代替 id）。
- Changed: ended subagent 持久保留直到 close（删除 10 分钟自动清理与 fleet 4 秒驻留）。
- Removed: Conversation Viewer overlay（由 SessionView 取代）。

- [ ] **Step 4: 全量检查**

```bash
npm run lint
npm run typecheck
npm run test
```

全部通过（lint 警告清零；biome 可自动修的用 `npm run lint:fix` 后复查 diff）。可选：`PI_E2E_LIVE=1 npm run test:e2e` 由用户手动跑（需要真实模型登录）。

---

## Self-Review 记录

**Spec 覆盖核对：**
- §1 关闭生命周期（状态模型、close 语义、cancelNudge、group 摘除、用户轮次状态循环、不发通知）→ Task 3（manager）、Task 5（onClose 接线含 cancelNudge + removeAgent）、Task 8（用户轮次路由与 per-turn abort）。✓
- §2 命名与工具 → Task 1（names）、Task 2（resolve/name 字段）、Task 5（两工具 + 描述 + 通知带名）。✓
- §3 SessionView（布局、transcript 管线、编辑器、按键矩阵、切出结算）→ Task 7、Task 8。✓
- §4 Fleet List 改造 → Task 6（roster/行渲染/删 linger）、Task 9（Enter → SessionView、/agents 菜单、守卫改名）。✓
- §5 测试策略 → 各任务测试 + Task 10（存量收敛 + e2e + 全量）。✓

**类型一致性核对：** `CloseOutcome`、`resolve`、`setViewingAgent`、`confirmClose`、`openSessionView`/`SessionViewDeps`、`SubagentTranscript` 公开成员、`agentRecords/buildRoster/renderFleetBar/statusIcon` 签名在 Task 2–9 间一致；`record.name/closing/countedInBackground/worktreeBaseCwd` 在 types.ts 与各使用点一致。

**已知风险（实现时验证）：**
- pi 组件的公开字段签名（`BashExecutionComponent.setComplete`、`CustomMessageComponent` 构造、`AgentSession.cwd/extensionRunner`）以编译器为准微调。
- overlay 全屏遮盖依赖"render 恰好 rows 行"——终端 resize 时行数重算即可，无需额外处理。
