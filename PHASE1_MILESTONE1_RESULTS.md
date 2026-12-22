# Phase 1 Milestone 1: Configurable Execution Budgets — COMPLETE

## Verification Summary

- **Full suite**: 619 pass, 13 fail (same 13 pre-existing failures as the baseline of 598 pass / 13 fail; +21 new passing tests, no regressions)
- **`tsc --noEmit`**: clean
- **New tests**: `src/agent/loop.budget.test.ts` (10), `src/queue.test.ts` (+3), `src/queue-runner.test.ts` (6), `src/config.test.ts` (+2)

## Requirements Status

| # | Requirement | Status | Evidence |
|---|-------------|--------|----------|
| 1 | maxSteps from config.json into runAgent() | Verified | `src/config.ts:73`, `src/agent/loop.ts:197-202` (`loadConfig()` → `clampSteps(config.maxSteps, 40)`) |
| 2 | Task override of global maxSteps | Verified | `src/agent/loop.ts:201-202` — `callbacks.maxSteps` wins; invalid/negative/NaN/Infinity falls back to the configured value; fractions floor to ≥1 |
| 3 | maxTurnTimeMs from config.json | Verified | `src/config.ts:78`, `src/agent/loop.ts:198-208` — `callbacks.maxTurnTimeMs` → `config.maxTurnTimeMs` → none; per-task `0` disables a configured timeout |
| 4 | Timeout interrupts in-flight operations | Verified | `src/agent/loop.ts:216-241` (`turnAbort` AbortSignal passed to provider `chatOpts.signal`, `toolCtx.signal`, pacing, compaction) + `abortable()` race (`loop.ts:410`) wraps provider calls (`loop.ts:591`) and tool execution (`loop.ts:825`, `loop.ts:879`) so a non-cooperative provider/tool cannot hold the turn open. bash kills its process tree on abort. |
| 5 | Approval time excluded from timeout | Verified | `src/agent/loop.ts:237-252` — timer is paused while `confirmTool` is pending and re-armed after; the wrapper is used for both the /approve gate and the `ApprovalRequiredError` path (`invokeWithApproval`) |
| 6 | Termination reasons consistent | Verified | `AgentResult.finishReason` (`loop.ts:77`) set on every exit: `stop`, `max_steps`, `timeout`, `aborted`, `error`, `cost_cap`, `cost_cap_unavailable` |
| 7 | Invalid budget values handled | Verified | Runtime: `clampSteps`/`turnTimeLimit` (`loop.ts:34-41`); config: `validateConfig` requires positive integers for both (null/omitted allowed) (`config.ts:190-195`) |
| 8 | Cost/token budgets enforced | Verified | Existing enforcement untouched; `finishReason` added to cost-cap exits |
| 9 | No duplicate variables | Verified | `maxSteps` / `maxTurnTimeMs` declared once each in `runAgent` |
| 10 | Backward compatibility | Verified | Defaults unchanged: `maxSteps: 40`, `maxTurnTimeMs: undefined`; full suite failure count unchanged |

## Config propagation wiring
- `src/ui/repl.ts` — `init()` seeds `maxSteps` from `config.maxSteps`; `/reload-config` refreshes it (unless `--max-steps` CLI flag overrides). `maxTurnTimeMs` reaches `runAgent()` automatically through its `loadConfig()` fallback.
- `src/queue-runner.ts` — no longer forces `?? 40`; leaves `maxSteps` undefined so config.json applies.

## Focused tests added (Milestone 1)
- Global config propagation (`maxSteps`, `maxTurnTimeMs` via `VIBECODER_CONFIG`)
- Per-task override precedence (including per-task `maxTurnTimeMs: 0` disabling a configured timeout)
- Invalid overrides (-5, NaN, Infinity, 1.9) falling back to configured values
- Timeout during an active provider request (provider ignores signal) — signal aborted, elapsed bounded, `finishReason: "timeout"`
- Timeout during a long-running shell command (`bash` `sleep 5`, 250ms budget)
- Timeout when a tool ignores its abort signal
- Approval waiting excluded from timeout (interactive gate + permission-model path) and clock re-armed afterwards
- User cancellation reported as `aborted`, not `timeout` (mid-flight and pre-aborted)
- Backward-compatible defaults
- `validateConfig` rejects `0`, negative, fractional, NaN, Infinity, non-number budgets; budget values persist across config reload in user `config.json`

## Known limits (honest)
- Interruption relies on `ctx.signal` for cleanup. bash kills its child process tree; a non-cooperative tool's promise is abandoned by the turn (the turn ends on time) but whatever it keeps doing in the background is not forcibly cancelled.
- Timer pause covers only time spent inside an open `confirmTool` prompt.
