# Phase 1 — Milestone 2: Persistent Task Execution — COMPLETE

## Acceptance Criteria

- [x] Task state survives application restarts — `queue.json` round-trips all result fields; `resetQueueRoot()` reload from disk tested (`src/queue.test.ts`, `src/queue-runner.test.ts`)
- [x] Task recovery from interruption works — `resetStale()` returns dead-runner `running` tasks to `queued` while keeping partial `executionLogs`/`durationMs` (`src/queue.ts:313+`, tested)
- [x] Task result storage and retrieval works — `done` stores `finalText`, `result`, `executionLogs`, `durationMs`, `toolCallSummary`, `completedAt`; permanent failure stores `error`, `failedAt`, logs, duration
- [x] Queue drainage works with persisted tasks — `drainQueue()` runs tasks persisted before a restart; cancelled tasks are skipped
- [x] Task cancellation with state preservation — `runAgent` abort (`finishReason: "aborted"`) → `runQueuedTask` calls `cancelTask()` keeping `finalText`, logs, tool summary, duration; cancelled tasks are never handed out, claimed, retried or resurrected by `resetStale()`
- [x] Budget configuration persists across restarts — user `config.json` `maxSteps`/`maxTurnTimeMs` survive reload (tested in `src/config.test.ts`)
- [x] Full test suite: 619 pass, 13 fail (same pre-existing 13 failures as baseline, no regressions)
- [x] TypeScript: `tsc --noEmit` clean

## Implementation

- `src/queue.ts`
  - `TaskStatus` adds `"cancelled"`; `QueuedTask` adds `cancelledAt` (alongside existing `finalText`, `executionLogs`, `durationMs`, `toolCallSummary`, `completedAt`, `failedAt`)
  - `markTaskDone(id, result, extra?)`, `markTaskFailed(..., extra?)`, `markTaskRetry(..., extra?)` accept and persist extra fields; `completedAt`/`failedAt` timestamps
  - New `cancelTask(id, partial?)` preserves partial state, sets `status: "cancelled"`, `cancelledAt`, `finishedAt`, clears `runnerPid`/`retryAfter`
  - `claimTask` refuses cancelled tasks; `nextQueued`/`resetStale` already ignore anything not queued/running/failed
- `src/queue-runner.ts`
  - `runQueuedTask` collects a bounded (200-line) `executionLogs` buffer and per-tool counts (`toolCallSummary` like `bash×1, read_file×2`), plus `durationMs`
  - Success → `markTaskDone` with result metadata; aborted run → `cancelTask` with partial state; aborted during error path → `cancelTask`
  - Unfinished endings (`timeout`, `cost_cap`, `cost_cap_unavailable`, `error`) raise an error so they flow through the existing retry/backoff/fail-fast path with logs recorded
  - Leaves `maxSteps` undefined when not supplied so `config.json` applies
- `src/agent/loop.ts` — cancellation via caller `signal` returns `aborted: true`, `finishReason: "aborted"` (distinct from `"timeout"`)

## Tests added (Milestone 2)
- `src/queue.test.ts`: result fields survive reload; recovered running task keeps partial logs; cancelled task keeps partial state and is never retried
- `src/queue-runner.test.ts`: result storage on success (with tool call summary); drain of tasks persisted before restart; retry scheduling with logs; permanent failure stores error/logs/duration; cancellation during a running tool preserves partial state; cancelled task skipped by drainer
- `src/config.test.ts`: budget values persist across config reload

## Note on scope
- No `/queue cancel` REPL command was added (not part of the Milestone 2 plan/acceptance criteria). `cancelTask()` and signal-driven cancellation are available at the API/runner level.
