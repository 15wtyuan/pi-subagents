# Task 3 Report: AgentManager close lifecycle

## What I implemented

### `src/types.ts` (AgentRecord)
- `worktreeBaseCwd?: string` — base repo cwd the worktree was created from, so the close path can clean up the worktree with the correct repo cwd (not `worktree.path`).
- `countedInBackground?: boolean` — pairs the `runningBackground` increment/decrement precisely so resume turns aren't double-counted and close never over-decrements.
- (`closing?: boolean` was already present from Task 2.)

### `src/agent-manager.ts`
- **Types:** `OnAgentClose = (record, wasPending) => void`, `CloseOutcome = { id; name?; result: "closed" | "closing" | "not_found" }`.
- **Constructor:** added 5th param `onClose?`; removed the `cleanupInterval` field, its `setInterval`/`unref`, and `dispose()`'s `clearInterval`.
- **Removed** the 10-minute `cleanup()` method entirely. `clearCompleted` and `removeRecord` remain unchanged (session-switch cleanup still works).
- **Concurrency accounting:** `startAgent` now sets `record.countedInBackground = true` alongside `this.runningBackground++`. Both `.then` and `.catch` normal (non-closing) background paths decrement only when `countedInBackground` is set, then clear it — pair-safe.
- **Worktree base cwd:** `startAgent` sets `record.worktreeBaseCwd = baseCwd` right after `record.worktree = wt`.
- **Completion-path close branches:** at the very top of both `.then` and `.catch` (after `detach()`), `if (record.closing) { this.settleClose(record, session[, err]); return ...; }`. This bypasses all normal status handling AND the onComplete calls, so a closed agent never fires an onComplete notification.
- **`settleClose(record, session?, err?)`:** sets `status = "stopped"`, stamps `completedAt`, records error, attaches session, flushes the output file, cleans up the worktree via `record.worktreeBaseCwd`. If the user is viewing (`viewingAgentId === record.id`) it returns (pending-close); otherwise it calls `finalizeClose(record, false)`.
- **`finalizeClose(record, wasPending)`:** decrements `runningBackground` via the `countedInBackground` flag, disposes+drops the session, deletes from the map, drains the queue, then fires `onClose`.
- **`resume()` close branch + abort tweak:** after the await, `record.result`/`completedAt` are set first; then if `record.closing`, status→`stopped` and (if not viewing) `finalizeClose(record, false)` and return. Otherwise `status = signal?.aborted ? "stopped" : failure ? "error" : "completed"` (error only stored when not aborted). This is the "Esc during a user turn lands on stopped" behavior.
- **Public API:** `setViewingAgent(id | undefined)`, `close(ids)` → `CloseOutcome[]` via `closeOne`, `confirmClose(id)`.
  - `closeOne` resolves by id or name (Task 2 `resolve`); idempotent (returns `"closing"` if already `closing`); `not_found` echoes the input id. Queued→removed from queue then finalized (or pending if viewing). Running→dual-channel abort (`abortController.abort()` + `session.abort()`), finalization deferred to the in-flight completion path. Ended→finalize immediately (or pending if viewing).
  - `confirmClose` finalizes a pending-close with `wasPending = true`.

## Tests + results
- New: `test/agent-manager-close.test.ts` (8 tests) — all pass.
- Regression: `test/agent-manager.test.ts` — removed the obsolete "cleanup timer" describe block (asserted the deleted `cleanupInterval.hasRef()`); remaining 55 tests pass.
- `test/clear-completed-wiring.test.ts` — updated one stale docblock comment ("10-minute timer evicts them later" → "persist until explicitly closed"); passes.

## TDD evidence
- RED: `npx vitest run test/agent-manager-close.test.ts` → 8 failed (`setViewingAgent is not a function`, `close is not a function`, resume `expected 'completed' to be 'stopped'`).
- GREEN: `npx vitest run test/agent-manager-close.test.ts test/agent-manager.test.ts test/clear-completed-wiring.test.ts` → 65 passed.
- `npm run lint` → no fixes; `npm run typecheck` → clean.

## Files changed
- `src/types.ts`
- `src/agent-manager.ts`
- `test/agent-manager-close.test.ts` (new)
- `test/agent-manager.test.ts` (removed obsolete cleanup-timer test)
- `test/clear-completed-wiring.test.ts` (stale comment)

## Self-review findings (focus areas)
- **onComplete not fired for closing agents:** the `record.closing` branch returns before reaching any `onComplete?.()` call in both `.then` and `.catch`, and in `resume`. Verified by the "close a running agent" test (`completed === 0`).
- **countedInBackground pairs correctly:** increment sets the flag; every decrement site (`.then`, `.catch`, `finalizeClose`) is guarded by the flag and clears it, so `runningBackground` can't go negative or be decremented twice. `settleClose` does not decrement — `finalizeClose` does, so a viewed pending-close keeps the slot occupied until `confirmClose` (arguably correct: the agent is still parked/alive).
- **pending-close keeps record+session when viewing:** `settleClose` returns early when viewing; `closeOne` returns `"closing"`. Verified by the viewing test.
- **confirmClose finalizes:** verified, `wasPending = true`.
- **worktree cleanup uses baseCwd:** `settleClose` uses `record.worktreeBaseCwd` (guarded — only cleans when both `worktree` and `worktreeBaseCwd` are set), not `worktree.path`.

## Concerns
- A pending-close (viewed) running agent that finalizes via the completion path keeps its `runningBackground` slot until `confirmClose`. This matches the spec ("keep the record and session alive so the user can keep chatting"), but means a viewed closing agent still counts against concurrency until the user leaves. If that's undesired, `settleClose` could decrement on park — flagging for review, not changing without direction.
### Fix review (post-implementation)

Two additional coverage gaps were identified after the initial Task 3 merge:

1. **Viewed-RUNNING pending-close parks the record until confirmClose.** Covers the `settleClose` early-return at `this.viewingAgentId === record.id`. The test spawns an agent, sets it as the viewing agent, closes it (yields `"closing"`), then settles the in-flight run. It asserts the record is still defined (parked, not finalized) and that `confirmClose` after clearing the view finalizes with `wasPending === true`.

2. **Dual-channel abort: close on a running agent with a live session calls session.abort().** The existing running-close test had `record.session === undefined` at close time (neverRun skips `onSessionCreated`). This test attaches a mock session to the record before closing and asserts `session.abort()` was called, verifying the dual-channel abort path in `closeOne`.

Both tests added to `test/agent-manager-close.test.ts`; no src changes.

```
npx vitest run test/agent-manager-close.test.ts
✓ 10 passed (481ms)
```

- Unrelated pre-existing suite failures on this Windows environment: `worktree.test.ts` (real git worktree timeouts), `memory.test.ts`/`skill-loader.test.ts` (symlink tests need admin/dev-mode), `schedule-store.test.ts`/`agent-runner.test.ts` (path resolution). None touch the close lifecycle.
