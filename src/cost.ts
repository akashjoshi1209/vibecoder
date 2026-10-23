// ── cost tracking ──────────────────────────────────────────────────────────────
// Tracks token usage and estimated cost across turns. Persists a running
// session ledger in memory and can report per-turn and cumulative cost.

export interface CostEvent {
  turnIndex: number;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  estimatedCostUsd: number | null;
  timestamp: number;
}

export interface CostSummary {
  turnCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  totalCostUsd: number;
  unknownCostTurns: number;
  byTurn: CostEvent[];
}

const byTurn: CostEvent[] = [];
let turnIndex = 0;

// Rough per-token costs (USD). Keep updated as provider pricing changes.
const TOKEN_COSTS: Record<string, { input: number; output: number; reasoning?: number }> = {
  // GROQ (free tier: 0, paid tier approximations)
  groq:            { input: 0.0000,  output: 0.00000 },
  openai:          { input: 0.000005, output: 0.000015 },
  anthropic:       { input: 0.000003, output: 0.000015 },
  nvidia:          { input: 0.0000005, output: 0.0000015 },
  ollama:          { input: 0.0, output: 0.0 },
};

function rateFor(provider: string, _model: string): { input: number; output: number; reasoning?: number } | null {
  return Object.prototype.hasOwnProperty.call(TOKEN_COSTS, provider) ? TOKEN_COSTS[provider] : null;
}

/**
 * Per-million-token rates for a provider, for callers that need to price tokens
 * themselves — the agent loop, which enforces maxCostUsd and so must be able to
 * evaluate the cap between steps.
 *
 * The rate table is per-token above, so this scales by 1e6 to hand back the
 * per-million form the loop multiplies against raw token counts.
 */
export function ratesPerMillion(
  provider: string,
  model: string,
): { input: number; output: number; reasoning?: number } | undefined {
  const r = rateFor(provider, model);
  if (!r) return undefined;
  return { input: r.input * 1e6, output: r.output * 1e6, reasoning: r.reasoning };
}

/** True when a provider's pricing is known rather than the blanket fallback. */
export function hasKnownRates(provider: string): boolean {
  return Object.prototype.hasOwnProperty.call(TOKEN_COSTS, provider);
}

export function recordCost(params: {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  estimatedCostUsd?: number | null;
}): CostEvent {
  const rate = rateFor(params.provider, params.model);
  const reasoningTokens = Math.min(params.outputTokens, params.reasoningTokens ?? 0);
  const visibleOutputTokens = params.outputTokens - reasoningTokens;
  const inputCost = rate ? params.inputTokens * rate.input : 0;
  const outputCost = rate ? visibleOutputTokens * rate.output : 0;
  const reasoningCost = rate ? reasoningTokens * (rate.reasoning ?? rate.output) : 0;
  const event: CostEvent = {
    turnIndex: turnIndex++,
    provider: params.provider,
    model: params.model,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    reasoningTokens: params.reasoningTokens,
    estimatedCostUsd:
      params.estimatedCostUsd !== undefined
        ? params.estimatedCostUsd
        : rate
          ? inputCost + outputCost + reasoningCost
          : null,
    timestamp: Date.now(),
  };
  byTurn.push(event);
  return event;
}

export function costSummary(): CostSummary {
  const totalInput = byTurn.reduce((s, e) => s + e.inputTokens, 0);
  const totalOutput = byTurn.reduce((s, e) => s + e.outputTokens, 0);
  const totalReasoning = byTurn.reduce((s, e) => s + (e.reasoningTokens ?? 0), 0);
  const totalCost = byTurn.reduce((s, e) => s + (e.estimatedCostUsd ?? 0), 0);
  const unknownCostTurns = byTurn.filter((e) => e.estimatedCostUsd === null).length;
  return {
    turnCount: byTurn.length,
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    totalReasoningTokens: totalReasoning,
    totalCostUsd: totalCost,
    unknownCostTurns,
    byTurn: byTurn,
  };
}

export function clearCostTracking(): void {
  byTurn.length = 0;
  turnIndex = 0;
}

export function costReportText(): string {
  const s = costSummary();
  if (!s.turnCount) return "  no cost data yet (this session)";
  const lines = [
    `  ${s.turnCount} turn(s)`,
    `  input:  ${s.totalInputTokens.toLocaleString()} tokens`,
    `  output: ${s.totalOutputTokens.toLocaleString()} tokens`,
    `  reasoning: ${s.totalReasoningTokens.toLocaleString()} tokens`,
    `  estimated cost: $${s.totalCostUsd.toFixed(6)} known${s.unknownCostTurns ? `; ${s.unknownCostTurns} turn(s) have unknown pricing` : ""}`,
    ``,
    `  per-turn breakdown:`,
    ...s.byTurn.map((e) =>
      `    turn ${e.turnIndex}: ${e.provider}/${e.model} · in ${e.inputTokens} · out ${e.outputTokens}${e.reasoningTokens ? ` · reasoning ${e.reasoningTokens}` : ""} · ${e.estimatedCostUsd === null ? "cost unknown" : `~$${e.estimatedCostUsd.toFixed(6)}`}`
    ),
  ];
  return lines.join("\n");
}
