# Claude Code–aligned background result delivery — 设计文档

日期：2026-07-28  
状态：已确认（用户批准）  

## 背景与问题

当前 background subagent 结果有多条并行交付通道：

1. `get_subagent_result` / `wait:true` 主动拉取全文  
2. complete 后 `subagent-notification` followUp（截断摘要 + 诱导再 get）  
3. spawn / tool 文案同时鼓励 “等 notify” 和 “去 get 全文”

实测（会话 `019fa767-bc72-70f6-9ae5-bc56cf00f40c`）：主会话对三个 Explore 先 `wait:true` 取完全文并综合，随后 group notify 再推一份 → **多一轮废 turn + 上下文重复**。

根因不是单点 timer bug，而是交付契约过重：把 Claude Code 的 async notify 与 RPC 式 pull 叠在一起，再用 `resultConsumed` + 200ms hold 做事后消重。

参考实现：

| 系统 | 哲学 |
|---|---|
| **OpenCode** | 仅同步 `task` tool_result，无 bg 双通道 |
| **Claude Code** | fg = tool_result；bg = 唯一 notify；`TaskOutput` 降权/DEPRECATED；`notified` CAS |
| **pi-subagents（现状）** | fg 正确；bg = notify **+** get 主路径 |

本设计：**与 Claude Code 对齐**（保留 pi 已有能力中不破坏该契约的部分）。

---

## 目标

1. **同一 agent 的最终正文，进入主会话 LLM 上下文至多一次。**  
2. **Background 主路径 = notify（完整 final text）**；未主动拉取时必达。  
3. **成功拉取后零 notify**；wait cancel 后恰一条 notify。  
4. **Agent 相关系统提示词 / spawn 回执 / 参数描述尽量贴 CC 原文气质与结构**（CC 文案经过规模验证）；pi 仅替换无对应概念（如 `SendMessage` → `resume` / `steer_subagent`）。  
5. **主提示路径不提及 `get_subagent_result`**，避免模型误用。  
6. **保留 smart group join**（仅打包，不承担交付正确性）。

非目标（本期不做）：

- 中途 auto-background、coordinator 强制全 async、Team/SendMessage 原名重做  
- 删除 `get_subagent_result` 工具注册（实现可留，**提示面消失**）  
- 改 `subagents:record` 落盘形态  
- 依赖 pi 撤回已发出的 followUp  

---

## §1 交付契约（模式互斥）

```text
Foreground Agent
  └─ 唯一交付：Agent tool_result（完整结果）
  └─ 不向模型 enqueue subagent-notification
  └─ 可继续 emit lifecycle / subagents:record（观察者 / UI，不进 LLM turn）

Background Agent
  └─ 启动 tool_result：仅 metadata（async_launched 语义）
  └─ 完成主交付：恰好一条 subagent-notification（完整 final text）
  └─ get_subagent_result：逃生口 only（见 §4）；成功读取 terminal ⇒ 锁 notified，不再 push
```

| 场景 | 主会话如何拿到结果 |
|---|---|
| 需要结果才能继续下一步 | **Foreground** `Agent`（默认） |
| 可并行、稍后再综合 | **Background**；结束本 turn；等 notification |
| 续聊已有 agent | `Agent resume=` / `steer_subagent`（对应 CC `SendMessage`） |
| verbose 对话轨迹 / 排障 | `get_subagent_result`（不在主提示出现）或 Read `outputFile` |

**禁止的编排（提示 + 实现共同压制）**

- bg + `wait:true` 当同步 RPC（实现仍可用，但 **Agent 文案不教**）  
- notify 截断后再 get 同一 final text  
- spawn 回执写 “用 get 取完整结果”

---

## §2 `notified` 闩（替换 race-based 抑制）

用单一布尔把 Claude Code 的 `task.notified` CAS 迁过来（可重命名现有 `resultConsumed`，语义统一为 **已向主会话 LLM 交付过结果**）。

### 规则

```text
tryNotify(record):
  if record.notified: return
  record.notified = true      # 先锁再发
  enqueue followUp(notification with full result)

on successful terminal get:
  record.notified = true      # 锁；取消任何 pending 打包
  return body

on wait cancel (结果未交给父):
  不 set notified
  → 日后 complete 路径仍可 tryNotify
```

### 谁 set `notified = true`

| 事件 | set? | send notify? |
|---|---|---|
| foreground 完成 | yes | no |
| background `tryNotify` CAS 成功 | yes | yes |
| `get_subagent_result` 成功返回 terminal | yes（返回前立刻） | no |
| `get` 且仍 running/queued、`wait:false` | no | — |
| `wait:true` 被 abort、正文未返回 | **no** | 之后仍可 |
| close / 聚合 stop 且已有替代说明给模型 | yes（防再推） | 视现 close 文案 |

### 完成时序（对齐 CC：先 completed，再 notify）

```text
1. 写 status / result / completedAt
2. resolve promise（waiters 可继续）
3. tryNotify / groupJoin 投递路径
```

Wait 成功路径：`await` 返回后 **第一件事** `notified = true`，再拼输出。  
与步骤 3 的先后由 CAS 保证：**先 mark 的 pull 会让 tryNotify no-op；先 tryNotify 的 push 会让后续 get 仍可读但不复 push**。

若 pull 与 push 极端同刻都读到 false：CAS 必须在单线程事件循环上对 record 同步翻转（`if (notified) return; notified = true`），保证只 send 一次。get 在 pull 路径也用同一同步段 set，不先 await 拼长字符串。

### 删除对正确性的依赖

- **`NUDGE_HOLD_MS = 200` 不再是正确性机制**（可删或保留为无关紧要的 UI debounce）  
- 不再依赖 “cancelNudge(groupKey)” 与 “cancelNudge(id)” 对账  

`clearCompleted(skipUnconsumed)`：未 `notified` 的 terminal record 仍保留（现 skipUnconsumed 语义保留，字段随 rename 更新）。

---

## §3 Notification 内容

### 模型可见 payload

与 CC `<task-notification>` 同构，**`<result>` = 完整 final assistant text**（不截断 300/500）。

```xml
<task-notification>
  <task-id>…</task-id>
  <tool-use-id>…</tool-use-id>   <!-- 若有 -->
  <output-file>…</output-file>
  <status>completed|failed|…</status>
  <summary>Agent "…" (description) completed</summary>
  <result>…完整 final text…</result>
  <usage>…</usage>
</task-notification>
```

### 禁止

- 默认 footer：`Use get_subagent_result for full output`  
- 默认截断 + “truncated, use get…”  

### 极大输出（次要，默认不做）

若未来要护栏：截断时 **只** 指向 `output-file` + Read，**不** 写 “调用 get_subagent_result”。本期默认 **全文**。

### 用户可见 UI

现有 `subagent-notification` renderer 可继续美化；模型 `content` 以 XML + 全文为准。

### 错误 / stopped / aborted

保持现有 `getStatusNote` / resume-on-error 提示挂在 notify（或 fg tool_result）上；error 时 hint resume（已有行为），与「正文只交付一次」不冲突。

---

## §4 `get_subagent_result`：保留实现，提示面消失

### 产品态度

对齐 CC `TaskOutput`：工具可在、**主路径当它不存在**。

| 用途 | 是否保留 |
|---|---|
| 日常 bg 取结果 | **否**（notify） |
| `verbose: true` 拉对话轨迹 | 是（排障/深挖） |
| status 快照 | 是（实现保留，**不写进 Agent 文案**） |
| `wait:true` | 实现保留（cancel 契约 #158）；**Agent / guidelines 不提** |

### 提示词策略（硬约束）

| 表面 | 是否出现 `get_subagent_result` 名称或“去拉取结果” |
|---|---|
| Agent tool `description`（full/compact/custom 模板默认） | **否** |
| Agent `promptGuidelines` | **否** |
| Background spawn tool_result 回执 | **否** |
| Notify content / footer | **否** |
| system 级 “Available tools” 长说明 | **尽量无**；若 pi 强制 `promptSnippet`，用极短中性句或不贡献行为指导（见下） |
| `get_subagent_result` 自身 `description` | 极短、贬权；可仿 CC DEPRECATED 语气，**不**教 wait 编排 |
| README / 开发者文档 | 可写真实能力（给人看，不进模型主路径） |

`promptSnippet` 建议二选一（实现时取与 pi API 兼容者）：

- 省略或空（若允许），或  
- 单行贬权：`Optional agent status/transcript (prefer completion notifications)`  

**禁止** 在 snippet 里写 “check background agent results” 这种会抢主路径的句子。

### 实现行为（给 escape hatch）

- Terminal + 成功返回正文：先 `notified = true`  
- `wait:true` + abort：不 set `notified`  
- `verbose`：在已锁 notified 后附加 transcript（不触发第二份 notify）

---

## §5 提示词对齐 Claude Code（核心）

原则：**尽量模仿 CC 的 Agent 工具描述结构、句式与禁令**；只替换 pi 有而 CC 无、或名字不同的概念。

源参考（claude-code-clone）：

- `src/tools/AgentTool/prompt.ts` → `getPrompt()`  
- `src/tools/AgentTool/AgentTool.tsx` → `run_in_background` 参数描述、async launch tool_result 文案  
- `src/coordinator/coordinatorMode.ts` → notification 到主会话的交互范例（精神：分 turn、不编造结果）  
- `src/tools/TaskOutputTool/TaskOutputTool.tsx` → pull 工具 DEPRECATED 语气（仅 get 自身 description）

### 5.1 Agent tool description 应对齐的句子（改编映射）

CC 原文关键句（应 ked 入 pi，必要时轻改专有名）：

```text
- You can optionally run agents in the background using the run_in_background
  parameter. When an agent runs in the background, you will be automatically
  notified when it completes — do NOT sleep, poll, or proactively check on its
  progress. Continue with other work or respond to the user instead.

- Foreground vs background: Use foreground (default) when you need the agent's
  results before you can proceed — e.g., research agents whose findings inform
  your next steps. Use background when you have genuinely independent work to
  do in parallel.

- When the agent is done, it will return a single message back to you. The
  result returned by the agent is not visible to the user. To show the user
  the result, you should send a text message back to the user with a concise
  summary of the result.

- To continue a previously spawned agent, use SendMessage with the agent's ID
  or name as the `to` field.
  → pi: use Agent with resume=<id or name>, or steer_subagent while running.

- Launch multiple agents concurrently … single message with multiple tool uses
- Writing the prompt: "smart colleague who just walked into the room…"
- Never delegate understanding.
```

**明确删除、且不得再写回的 pi 现有句：**

```text
- Use get_subagent_result to retrieve full results …
- Use get_subagent_result to retrieve full results, steer_subagent …（spawn 回执）
- …(truncated, use get_subagent_result for full output)
- 任何把 wait:true / get 写成并行编排主路径的 guidelines
```

### 5.2 Background spawn tool_result（对齐 async_launched）

贴近 CC：

```text
Async agent launched successfully.
agentId: {id} (internal ID - do not mention to user. Use Agent resume=… / steer_subagent to continue this agent.)
Name: {name}
Type: …
Description: …
The agent is working in the background. You will be notified automatically when it completes.
Do not duplicate this agent's work — avoid working with the same files or topics it is using.
Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.
output_file: {path}
```

可选（仅当需要进度、且用户问起时）：CC 允许 Read/tail output file——**用 Read/bash，不点名 get_subagent_result**。

### 5.3 `run_in_background` 参数 description

对齐 CC 一字不差精神：

```text
Set to true to run this agent in the background. You will be notified when it completes.
```

不加 “then call get…”。

### 5.4 `promptGuidelines`（短列表）

只保留 CC 式行为锚点，例如：

- 匹配 agent type 时再用 Agent；已知路径直接用 read/grep  
- Background：自动通知完成；do NOT sleep/poll/proactively check progress  
- Trust but verify 代码改动  
- 并行：单 message 多 tool_use  

**不出现** get_subagent_result / wait。

### 5.5 compact / custom 模式

- `compact`：同一交付语义的缩比版；bounce 句保留 “notified when completes — never poll”；**不提 get**  
- `custom` 用户模板：changelog/README 注明交付契约；默认示例模板与官方 full 对齐  

### 5.6 不机械复制的部分

- CC fork-subagent / team / isolation remote / GrowthBook 分支  
- Coordinator 整页 system prompt（非 tool description）；若未来 pi 有 coordinator 模式再单开  
- 订阅等级相关 concurrency 句子可按 pi 恒真处理（始终允许并行说明）  

pi 特有且保留的说明（压缩、不冲撞 CC 必态）：

- `maxTurns` / `auto_close` / `schedule` / `isolation: worktree` / custom agents 路径  
- **勿** 借这些段落重新引入 get  

---

## §6 Group join（保留）

### 大白话

多个后台 agent 快同时完成时，**打包装成一次敲门**，避免主会话被叮三次、开三轮。

### 设计位置

- **打包层**，不是第二套交付语义  
- 每个 agent 仍有独立 `notified`  
- deliver 时只包含 `!notified` 的成员  
- 全部已 pull/已 notify → 整组静默  
- 超时 / straggler 逻辑可保留（慢的稍后补一包）  
- 默认 `smart` 不变；`async` = 各掉各的（更像裸 CC）  

### 实现注意

- `tryNotify` / group deliver 共用 `notified` CAS  
- 不再用 200ms hold 防双交付  
- close 从 group 摘除（已有 `removeAgent`）保留  

Notify 合并消息外层可保留 `Background agent group completed: N agent(s) finished`，内层每人一个完整 `<task-notification>`（全文 result）。

---

## §7 Foreground 不变式

- 结果只在 `Agent` tool_result  
- 完成时 `notified = true`，生命周期事件仍可发  
- 不给模型发 bg 风格 followUp  
- 现有 “结果完整 / 任务是否完成” 文案（#174）保留  

---

## §8 Schedule

`schedule` 触发的 spawn 仍是 background；完成只走 **同一条** notify 主路径。  
不新开交付通道。spawn/ack 文案与手动 bg 一致。

---

## §9 与现有字段 / API

| 现有 | 处理 |
|---|---|
| `resultConsumed` | 语义改为 `notified`（可 rename 或别名兼容内部） |
| `get_subagent_result` 工具 | 保留；提示降权到近不可见 |
| `wait:true` | 保留实现 + cancel 契约；主提示不提 |
| `NUDGE_HOLD_MS` | 去掉正确性职责 |
| `group-join.ts` | 保留；耦合 `notified` |
| `list_subagents` / `close_subagent` / `steer_subagent` | 保留；close 与 notified 协作防二次推 |
| 工具名 Agent / get_subagent_result / steer_subagent | 不改名（扩展既有约定） |

---

## §10 成功判据与测试矩阵

### 行为判据

1. bg 完成且从未 get → 恰好 1 条模型可见 notify，`<result>` 为全文  
2. get 在 notify 前成功读 terminal → 0 条 notify，正文仅在 toolResult  
3. `wait:true` 跨 complete 成功返回 → 0 条 notify  
4. `wait:true` abort → 之后恰好 1 条 notify  
5. 三并行 bg 全靠 notify（主会话不 get）→ group 或分发后每人正文只出现一次  
6. 三并行 + 前二 get + 第三 wait（再现用户 log）→ **零** 事后 group notify 废 turn  
7. foreground → 无 subagent-notification followUp  
8. Agent description / guidelines / spawn 回执 / notify：**不出现** `get_subagent_result` 字符串  

### 建议测试

- 单元：`notified` CAS（notify 后 get、get 后 notify、双 tryNotify）  
- 单元：wait success vs cancel  
- 单元：group 全员 notified → 静默；部分 notified → 只推剩余  
- 提示词单测/快照：full+compact description 与 spawn 字符串断言不含 get 名  
- e2e（faux）：bg → notify 全文；bg+get → 无第二 push  

---

## §11 迁移与 BREAKING

**行为 BREAKING（API 名可不变）：**

- Notify 默认全文（上下文形态变；总次数应下降）  
- 依赖 “截断 notify + get 全文” 的流程改为只读 notify  
- 把 bg+wait 当主 RPC 的编排应改为 foreground（wait 仍可用但不被鼓励）  
- spawn/tool 文案变更 → 模型行为偏移（预期更少误 get）  

CHANGELOG：`### Changed` 下 **BREAKING** 写清交付契约；README Background / tools 表更新。

---

## §12 实现切分（后续 plan，不在本文展开）

1. `notified` CAS + complete 时序 + get 成功锁  
2. Notify 全文 + 去 get footer  
3. Agent / spawn / guidelines / 参数文案贴 CC  
4. get 工具 description/snippet 贬权  
5. 去掉 hold 正确性依赖；group 接 `notified`  
6. 测试矩阵 + CHANGELOG/README  

---

## 已确认决策

| # | 决策 | 选择 |
|---|---|---|
| 1 | Notify 正文 | **完整 final text**（对齐 CC） |
| 2 | Group join | **保留**（打包优化） |
| 3 | `get_subagent_result` | **实现保留；主提示路径不提 / 极贬权** |
| 4 | 系统提示 | **尽量模仿 CC 已验证文案**，仅替换 pi 映射概念 |
| 5 | 主交付 | **bg = notify only；fg = tool_result only** |

---

## 开放项（已关掉）

1. `resultConsumed` → **rename 为 `notified`**（内部字段 + 测试一齐改；语义：已向主会话 LLM 交付）。  
2. get 的 `promptSnippet`：若 pi 要求非空 → 单行贬权 `Optional agent status/transcript (prefer completion notifications)`；可空则省略。  
3. compact 模式：**是**，与 full 同交付语义的 CC 缩写，不提 get。  
