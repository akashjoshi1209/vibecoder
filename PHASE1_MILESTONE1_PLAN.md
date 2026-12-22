# Phase 1 — Milestone 1: Configurable Execution Budgets

## Design Plan

### Overview
Extend the existing execution budget system (maxSteps, maxInputTokens, maxInputTokensPerMinute, maxCostUsd) to be fully configurable via `config.json` with backward-compatible defaults, per-task overrides, and clear termination reasons.

### Key Principles (from architectural requirements)
- **Verify against clean baseline**: 14 test failures are pre-existing; config changes do not add new failures
- **Extend existing architecture**: Build on `maxSteps`, `maxInputTokens`, `maxInputTokensPerMinute`, `maxCostUsd` already present
- **Security as prerequisite**: Permission enforcement, cancellation (AbortSignal), process isolation already exist
- **No simulated semantic search**: All budget tracking is exact token/cost counting
- **Distinguish test tiers**: unit-tested (individual functions), integration-tested (component interactions), experimentally verified (runtime behavior)
- **Preserve public interfaces**: Backward-compatible defaults; no breaking changes

### Current State (Verified)
| Feature | Current Implementation | Location |
|---------|----------------------|----------|
| `maxSteps` | Hard-coded default 40 in `runAgent()` | `src/agent/loop.ts:178` |
| `maxInputTokens` | Config field in `RootConfig`; used for token budgeting in loop | `src/config.ts`, `src/llm/router.ts`, `src/agent/loop.ts` |
| `maxInputTokensPerMinute` | `RatePacer` in `src/llm/pace.ts`; used in loop via `options.maxInputTokensPerMinute` | `src/llm/pace.ts`, `src/llm/router.ts`, `src/agent/loop.ts` |
| `maxCostUsd` | Config field; enforced between steps in loop | `src/config.ts`, `src/agent/loop.ts` |
| `timeout` per tool call | Present in bash tool; default 120000ms | `src/tools/bash.ts` |

### Required Changes

#### 1. `src/config.ts` — Add `maxSteps` to `RootConfig` and `FALLBACK_CONFIG`
- Add `maxSteps?: number` to `RootConfig` interface (default: 40 via FALLBACK_CONFIG)
- Add validation: `maxSteps` must be `>= 1` (or `undefined` → default 40)
- Keep existing `maxCostUsd`, `maxInputTokens`, `maxInputTokensPerMinute` unchanged

#### 2. `src/agent/loop.ts` — Make `maxSteps` configurable per turn
- Change `const maxSteps = callbacks.maxSteps ?? 40;` to read from `callbacks.maxSteps` 
- `callbacks.maxSteps` comes from `runAgent()` parameter; if `undefined`, fall back to `callbacks.maxSteps ?? 40`
- Ensure `maxSteps` is always a number ≥ 1 (clamp)
- Add clear termination reason in `AgentResult` when `maxSteps` is reached

#### 3. `src/agent/loop.ts` — Add per-task `maxSteps` override
- The `runAgent()` function already accepts options including `maxSteps` 
- Pass `callbacks.maxSteps` through from `runAgent()` → agent loop
- If `callbacks.maxSteps` is set (per-task override), use it; otherwise use config default 40

#### 4. `src/agent/loop.ts` — Add configurable time budget
- The loop already has no hard wall on total time; each step's provider call has `timeoutMs` from config
- Make the per-step timeout configurable via `options.timeoutMs` in `runAgent()` (already present in tool args)
- Add `maxTurnTimeMs` option to `runAgent()`; if set, terminate after this many ms regardless of step count
- Add termination reason: `"timeout"` when maxTurnTimeMs exceeded

#### 5. `src/agent/loop.ts` — Add token budget enforcement
- Token budget already partially enforced via `maxInputTokens` and `SAFETY_FACTOR = 1.3`
- Make `maxInputTokens` fully configurable (already is via config)
- Ensure `SAFETY_FACTOR` is documented and configurable if needed
- Add termination reason: `"context_cap"` when input budget exceeded (already partially works)

#### 6. `src/agent/loop.ts` — Clear termination reasons
- Currently these exist:
  - `"cost_cap"` — when `spentUsd >= costCap`
  - `"costCapUnavailable"` — when usage reporting missing
  - `"max_steps"` — when `step >= maxSteps`
- Add:
  - `"timeout"` — when `maxTurnTimeMs` exceeded
  - `"budget_exceeded"` — when token budget (maxInputTokens) exceeded before provider call

#### 7. Tests
- Unit tests for budget enforcement in `src/agent/loop.test.ts` (or equivalent)
- Edge cases: maxSteps=1, maxSteps=0 (clamp to 1), negative values, timeout scenarios
- Verify 14 pre-existing failures unchanged after changes

### Affected Files
| File | Changes |
|------|---------|
| `src/config.ts` | Add `maxSteps` to `RootConfig` interface + `FALLBACK_CONFIG`; add validation |
| `src/agent/loop.ts` | Make `maxSteps` configurable; add `maxTurnTimeMs`; add termination reasons; pass `callbacks.maxSteps` |
| `src/llm/router.ts` | Pass `maxSteps` through `RouteResult` if needed (might not be needed — maxSteps is loop-level, not route-level) |
| `src/tools/bash.ts` | Timeout already present; may add budget field pass-through |
| `src/test/` (if exists) | Add budget enforcement tests |

### Risks
| Risk | Mitigation |
|------|------------|
| **Breaking change**: Changing `maxSteps` default may affect existing users | Keep backward-compatible: FALLBACK_CONFIG default stays 40; only add `maxSteps` as optional field; existing configs without `maxSteps` get default 40 |
| **Test failures**: 14 pre-existing sandbox permission failures must not increase | Run full test suite after changes; verify failure count identical |
| **Token budget confusion**: `maxInputTokens` vs `maxSteps` vs `maxCostUsd` may overlap | Clear documentation: `maxSteps` = step count ceiling; `maxInputTokens` = per-request input token cap; `maxCostUsd` = total spend ceiling; all three independent but can interact |
| **Timeout interaction**: `maxTurnTimeMs` could conflict with `maxSteps` | `maxTurnTimeMs` terminates regardless of step count; both can fire on same turn; prioritize `maxTurnTimeMs` if both triggered |

### Test Strategy
- **Unit tests**: Test individual budget functions (clamp, validation) — `src/config.test.ts` style
- **Integration tests**: Run `bun test` full suite; verify 597 pass, 14 fail (same as baseline)
- **Edge cases**:
  - `maxSteps: 1` → agent takes exactly 1 step then terminates
  - `maxSteps: undefined` → defaults to 40 (backward compatible)
  - `maxTurnTimeMs: 0` → no time limit (or very large default)
  - Both `maxSteps` and `maxTurnTimeMs` set → whichever fires first terminates
  - `maxInputTokens` very small → provider may return ContextTooLargeError on first call

### Implementation Order
1. `src/config.ts` — Add `maxSteps` field + validation (no runtime impact if unchanged)
2. `src/agent/loop.ts` — Wire `maxSteps` from callbacks; add `maxTurnTimeMs`; add termination reasons
3. Run `bun test` → verify 597 pass, 14 fail
4. Run `bun run typecheck` → clean
5. Inspect `git diff` → document changes
6. Milestone verified → proceed to next milestone

### Architectural Decision Log
- **Decision**: Make `maxSteps` a config.json field with runtime override via `runAgent()` callbacks
- **Why**: Users can set global default in config.json; callers can per-task override; backward compatible
- **Alternative considered**: Hard-code new maxSteps value — rejected; users may have tuned to 40
- **Decision**: Add `maxTurnTimeMs` as separate timeout — distinct from step budget; users may want time-limited runs regardless of step count
- **Why**: Some tasks may be stuck in infinite loops even within step limit; time budget provides safety net
- **Decision**: Keep `maxInputTokens` and `maxCostUsd` as already existing; only add `maxSteps` and `maxTurnTimeMs` as new configurable budgets
- **Why**: Minimal change principle — build on what already exists rather than redesigning the entire budget system

### Success Criteria (for this milestone)
- [ ] `maxSteps` configurable via `config.json`; default 40 backward-compatible
- [ ] Per-task `maxSteps` override via `runAgent()` callbacks
- [ ] `maxTurnTimeMs` configurable; terminates with reason "timeout"
- [ ] Clear termination reasons in `AgentResult`: "max_steps", "timeout", "budget_exceeded"
- [ ] Full test suite: 597 pass, 14 fail (same as baseline — no regressions)
- [ ] `tsc --noEmit` clean
- [ ] git diff documents all changes; no unintended modifications