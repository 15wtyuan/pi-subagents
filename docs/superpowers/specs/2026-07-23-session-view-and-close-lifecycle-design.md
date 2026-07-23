# SessionView 全屏视图与 subagent 关闭生命周期 — 设计文档

日期：2026-07-23
状态：已确认（用户逐段批准）

## 背景与目标

重构 pi-subagents 的会话查看与管理体验，做三件事：

1. **删除 Conversation Viewer**，代之以全屏 SessionView：Fleet List 中选中 subagent 即"切换"到该 agent 的会话视图，选 main 切回。主流程与 subagent 感知上共用一个 TUI。
2. **用户可直接向 subagent 的信息流追加消息**：视图底部是 pi 原生编辑器，体验与主流程一致。
3. **引入"关闭"生命周期**：subagent 结束后不再自动清理，持久保留（内存级）直到主 agent 主动 close；主 agent 可唤醒任何已结束未关闭的 subagent。

### 关键技术约束（源码调研结论）

- pi 的 `switchSession`/`newSession`/`fork` 都会 `teardownCurrent()` → `session.dispose()`，销毁当前主会话，不能用于"切过去再切回来"。主 chat transcript 也无扩展可替换的入口。
- `ctx.ui.custom({overlay: true})` 可将组件合成到整个屏幕之上（支持 `width: "100%", maxHeight: "100%"`），并独占键盘焦点。全屏 overlay 是唯一可行的"切换"载体。
- **pi 把主 TUI 的全部渲染组件导出给扩展**（`packages/coding-agent/src/index.ts`）：`AssistantMessageComponent`、`UserMessageComponent`、`ToolExecutionComponent`、`BashExecutionComponent`、`CompactionSummaryMessageComponent`、`BranchSummaryMessageComponent`、`SkillInvocationMessageComponent`、`CustomMessageComponent`、`CustomEditor`、`FooterComponent`、`DynamicBorder`，以及 `getMarkdownTheme`/`getSelectListTheme` 等主题工具。全部可脱离 `InteractiveMode` 独立构造。
- 事件接线模式可直接照搬 `interactive-mode.ts` 的 `subscribeToAgent`（约 200 行的 switch）；subagent 的 `AgentSession` 与主会话同类、发同样事件。
- `getEditorTheme()` 未导出，但其内容仅 `borderColor` + `getSelectListTheme()`（后者已导出），可逐字段内联构造。包 `exports` 仅暴露 `.` 与 `./rpc-entry`，禁止深路径 import。

## §1 生命周期与关闭语义

### 状态模型

```
queued ──┐
         ├─→ running ──→ ended（completed / steered / aborted / stopped / error）──→ closed
         │                    ↑ 可 resume 唤醒回到 running                       （终态，移除）
         └─ close 可直接作用于任意状态
```

- **ended 不再自动消失**：删除 `AgentManager` 的 10 分钟 `cleanup()` 定时器与 Fleet List 的 4 秒 `FINISHED_LINGER_MS`。ended agent 一直保留（内存级），直到被 close。
- **session 切换/重启 = 全部隐式关闭**：`session_before_switch` 与 `session_shutdown` 时 abort + dispose 所有 agent（现有行为保留，语义即"全部关闭"）。跨 pi 重启不保留——本次不做持久化恢复（未来可作为独立迭代）。

### `manager.close(ids: string[])` 语义

| 目标状态 | 行为 |
|---|---|
| queued | 移出队列，标记 closed，移除 record |
| running | 先 abort（`abortController.abort()`），session 落地后 dispose，移除 record |
| ended | dispose session，移除 record |
| 用户正在 SessionView 查看该 agent | **pending-close**：record 打 `closing: true`（running 的先 abort），不 dispose 不移除；用户可继续查看甚至输入交流；用户在 fleet 栏切走时 SessionView 调 `manager.confirmClose(id)` 完成 dispose + 移除 |
| 已 closed / 不存在 | 幂等，返回 not found |

- pending-close 期间：fleet 栏显示 closing 标记；重复 close 同一 id 为 no-op；不支持 un-close。
- 关闭是终态：closed 后 `get_subagent_result` / `steer` / `resume` 全部返回 not found。`close_subagent` 工具描述写明"确认结果已消费再关"。
- 新增生命周期事件 `subagents:closed`（id、name、type、最终状态、是否 pending 后关闭），在真正 dispose 时发出（打标记时不发）。

### close 与通知流程的衔接（不破坏现有流程）

通知发生在 ended 那一刻（`onComplete` → `<task-notification>` followUp），close 只作用于之后，流程天然不受影响。两个边界必须在 `close()` 里处理：

1. **200ms 去抖窗口内被 close**：`close()` 必须 `cancelNudge(id)`，避免 agent 已关闭通知却送达。
2. **group-join 合并窗口内被 close**：`GroupJoinManager` 新增 `removeAgent(id)`——从 `agentIds`/`completedRecords` 摘除，组空则销毁，避免合并通知提到已关闭的 agent。

### 用户对话轮次的状态循环

用户在 SessionView 与 ended agent 对话时，状态可重入循环：`ended → running → ended`（completed/stopped/error），不限次数，直到 close。

- 用户输入走 **resume 式路径**（对齐 `manager.resume()`：更新 status/startedAt、重挂事件订阅、跑完落回 ended），**不触发 `onComplete` 通知**——用户在场，通知无意义。
- 用户轮次完成后更新 `record.result`（与 LLM resume 一致：result = 最新一轮输出）。已知边界：后台 agent 刚完成且主 agent 未读结果时，用户先聊一轮会覆盖 `record.result`；通知已带原始摘要，verbose 可看完整对话，影响可接受。

| 场景 | 路径 | 完成时通知主会话？ |
|---|---|---|
| 后台 agent 首次跑完 | spawn promise → `onComplete` | 发一次（现有行为） |
| 用户对运行中 agent 输入（followUp） | 消息并入当前 run | run 排干时发一次（即原始 spawn 那次，不额外发） |
| 用户对已结束 agent 输入（唤醒） | resume 式 | 不发 |
| 用户连续多轮对话 | 每轮 resume 式 | 不发 |
| LLM 用 `Agent(resume)` 唤醒 | `manager.resume()` | 不发（结果作为工具返回值） |

### resume 变化

`Agent(resume: ...)` 可唤醒任意 ended 且未 closed 的 agent（原受 10 分钟清理窗口限制）。Agent 工具描述补充说明。

### 不受影响

并发队列（maxConcurrent 只管 running）、output transcript 流写、worktree 清理、group-join 通知合并、上方 widget（仍只显示活跃 agent）。

## §2 工具接口与命名

### 随机命名

- spawn 时生成 `record.name`：`形容词-动物`（如 `brave-otter`、`swift-fox`），两份各 ~50 词词表（~2500 组合），存活 agent 集合内唯一（碰撞重摇）。
- 所有工具的 `agent_id` 参数统一接受 **id 或 name**（大小写不敏感），`manager.resolve()` 单点解析。
- 显示位置：Fleet 栏行首、SessionView 头部、widget、通知摘要、工具返回文本。

### `list_subagents`（新增）

无参数。返回全部存活（未关闭）agent 清单，每行一个：

```
brave-otter (a1b2c3d4) — Explore — running — "find auth endpoints" — 12 tools · 33.8k tokens · 45s
calm-heron  (e5f6a7b8) — general-purpose — completed — "review PR diff" — 7 tools · 12.1k tokens · 30s · closing
```

`closing` 后缀标出 pending-close。供 LLM 在 close/resume 前盘点现场。

### `close_subagent`（新增）

```ts
{ agent_ids: string[] }   // name 或 id，批量
```

返回每个目标的处置：`closed` / `closing (user is viewing; will close on exit)` / `not found`。工具描述写明：关闭是终态——释放 session，之后不可 resume/query；running 的先 abort；用户正在查看的进 pending-close；确认结果已消费再关。

### 存量工具改动

| 工具 | 改动 |
|---|---|
| `Agent` | `resume` 接受 name/id；描述补充"ended 未关闭的 agent 可被 resume 唤醒"；后台 spawn 返回文本带分配的 name |
| `get_subagent_result` | `agent_id` 接受 name/id |
| `steer_subagent` | `agent_id` 接受 name/id |
| 通知渲染 | `<task-notification>` 摘要与自定义渲染带 name |

### 隔离不变式

新两个工具名加入 `SUBAGENT_TOOL_NAMES` 排除表——subagent 永不继承这 5 个管理工具（防止 subagent 管理别的 subagent）。

## §3 SessionView 结构与按键

### 布局

全屏 overlay（`width: "100%", maxHeight: "100%"`），自上而下：

```
┌──────────────────────────────────────────────┐
│ header: ⠋ brave-otter · Explore · "desc"      │  spinner/状态图标 + name + type
│         12 turns · 34 tools · 33.8k · ctx 41% │  实时统计 + closing 标记 + queued 数
├──────────────────────────────────────────────┤
│ transcript viewport（可滚动，自动跟随底部）      │  pi 原生组件，与主 TUI 同一渲染路径
│  UserMessageComponent                         │
│  AssistantMessageComponent（流式 updateContent）│
│  ToolExecutionComponent ×N                    │
├──────────────────────────────────────────────┤
│ ╭ CustomEditor ─────────────────────────╮    │  pi 主编辑器本体
│ ╰───────────────────────────────────────╯    │
│ fleet bar: ⏺ main  ◯ brave-otter  ◯ calm-heron│  与主 TUI 下方 Fleet List 同一 roster
└──────────────────────────────────────────────┘
```

### transcript 渲染管线（新文件 `src/ui/transcript.ts`）

- **绑定**：切到某 agent 时遍历 `session.messages`，用 pi 组件重建全部历史（照搬 `addMessageToChat` 的分支逻辑：user/assistant/toolResult/bashExecution/compactionSummary/skillInvocation）。
- **直播**：订阅 session 事件，照搬 `subscribeToAgent` 接线——`message_start(assistant)` 建流式 `AssistantMessageComponent`；`message_update` 调 `updateContent` + 为 toolCall 建/更新 `ToolExecutionComponent`；`tool_execution_start/end/update` 驱动工具组件；`compaction_end` 后从 messages 全量重建（同 pi resume 时 `renderInitialMessages` 的策略）。
- **视口**：Container 子类，拼接子组件渲染结果后按 `scrollOffset` 开窗。Markdown 等组件内部有缓存，逐帧拼接成本低。
- **工具定义**：`ToolExecutionComponent` 构造传 `record.session.extensionRunner` 的注册工具定义（extension 工具正确渲染）；内置工具由其内部 `createAllToolDefinitions(cwd)` 解析。

### 编辑器（pi `CustomEditor`）

- `editorTheme` 内联构造（`borderColor` + `getSelectListTheme()`，与 `getEditorTheme()` 逐字段一致）；`keybindings` 用 `ctx.ui.custom` 工厂传入的；不带 autocomplete provider（slash 命令属主会话体系）。
- `onSubmit` 按状态路由：

| 当前状态 | 动作 |
|---|---|
| running | `session.followUp(text)` 排队，header 显示 queued 计数 |
| queued（未开跑） | push 到 `record.pendingSteers` |
| ended | resume 式用户轮次（`manager.resume()` 路径：status→running，跑完落回 ended），SessionView 持 per-turn AbortController |

### 按键分派

SessionView 是 focused component，内部先分派再委托编辑器：

| 按键 | 上下文 | 行为 |
|---|---|---|
| Esc | fleet 导航激活中 | 退出导航，焦点回编辑器 |
| Esc | 编辑器中，agent 在跑 | 中断：原始 run → `manager.abort(id)`；用户轮次 → turn controller abort。落回 stopped |
| Esc | agent 不在跑 | 无操作 |
| ↓ / ← | 编辑器为空 | 激活 fleet 导航（consume）——与主 TUI Fleet List 一致 |
| ↑↓ | 导航激活中 | 移动选择 |
| Enter | 导航选中 agent | 换绑：unsubscribe 旧 session → 旧 agent 若 pending-close 则 `confirmClose` → 绑定新 session 重建 transcript |
| Enter | 导航选中 main | 关闭 overlay 回主 TUI（pending-close 同上结算） |
| PgUp/PgDn、Shift+↑↓ | 任意 | 滚动 transcript（在底部时自动跟随） |
| Ctrl+D | 编辑器为空 | `ctx.shutdown()` 退出 pi——与主 TUI 一致 |
| 其余 | — | 委托 `CustomEditor.handleInput`（文本编辑、粘贴、历史） |

### 切出结算

用户切走（换 agent 或回 main）时，若当前 agent 带 `closing` 标记 → `manager.confirmClose(id)` 完成 dispose + 移除。这是 pending-close 的唯一结算点（兜底：session shutdown 全清）。

### 文件规划

- 新增：`src/ui/session-view.ts`（组件+按键）、`src/ui/transcript.ts`（历史重建+直播接线+视口）、`src/names.ts`（随机命名）
- 删除：`src/ui/conversation-viewer.ts`、`src/ui/viewer-keys.ts`（及对应测试）
- 修改：`fleet-list.ts`、`agent-manager.ts`、`group-join.ts`、`index.ts`、`types.ts`

### 已知限制

主 agent 用 `Agent(resume)` 唤醒一个用户正聊着的 agent 时，两边并发写同一 session——`AgentSession` 内部串行化 prompt，但 status 字段 last-writer-wins。边角场景，不解决。

## §4 Fleet List 改造

### roster 变化

- 纳入所有存活且有 session 的 agent：running / queued（已开跑有 session）/ ended / closing。删除 `FINISHED_LINGER_MS`——ended 的行保留到被 close。
- queued 但无 session 的（并发队列中）维持现状：不显示，开跑后出现。
- 行显示：`状态图标 + name + description · 耗时 · tokens`；running 用 ●，completed ✓，error ✗，stopped ■，closing 加后缀。

### 行为变化

| 交互 | 旧 | 新 |
|---|---|---|
| Enter 选中 agent | ConversationViewer overlay | SessionView 全屏视图 |
| Enter 选中 main | 退出导航回编辑器 | 不变 |
| agent 完成 | 行 4 秒后消失 | 行保留（直到 close），状态图标翻转 |
| SessionView 打开期间 | FleetList 让出按键（`viewerClose` 守卫模式换通用名） | 同左 |
| `/agents` 菜单 Running agents → 选中 | ConversationViewer | SessionView |

### 与 SessionView 内嵌 fleet 栏的关系

共享 roster 构建与行渲染纯函数（抽到共享模块，如 `fleet-roster.ts`），各自持有独立导航状态；SessionView 内用同样的 200ms tick 刷新（同现有 `TICK_MS`）。

## §5 测试策略

### 单元测试

- `agent-manager`：`close()` 对四种状态的处置（queued/running/ended/查看中→pending-close）；`confirmClose` 结算；close 幂等 + not found；close 时 `cancelNudge`；name 生成去重；`resolve` 按 name/id；清理定时器移除后 ended 不消失。
- `group-join`：`removeAgent` 摘除中途被 close 的 agent（组内有其他 / 组被摘空）。
- 工具层：`close_subagent`（批量、混合 id/name、部分 not found）、`list_subagents`（含 closing 后缀）schema + execute，沿用现有工具测试模式。
- `names.ts`：格式、唯一性重试。

### 组件测试

- `transcript.ts`：用脚本化消息序列（`test/helpers/pi-ai.ts` faux provider）验证历史重建分支覆盖（user/assistant/toolResult/bash/compaction）、流式事件接线、compaction 后重建。
- `session-view.ts`：按键分派矩阵（Esc 三种上下文、↓ 激活、Enter 换绑/回 main、消息按状态路由）、切走时 pending-close 结算。

### 存量测试调整

- 删除 `conversation-viewer.test.ts`、`conversation-viewer-keybindings.test.ts`。
- `fleet-list.test.ts` / `fleet-wiring.test.ts`：改断言新 roster（ended 保留）与 Enter 打开 SessionView。
- `clear-completed-wiring.test.ts`：`clearCompleted` 语义收敛为仅 session 切换/shutdown 全量清理，重写断言。
- e2e：print-mode faux e2e 补 `close_subagent` / `list_subagents` 路径；SessionView 属 TUI 交互，不进 print-mode e2e（组件测试覆盖）。
