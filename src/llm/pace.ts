import { sleepAbortable } from "./retry";

/**
 * Tracks an input-token-per-minute budget and paces requests so the sum of
 * estimated tokens sent within a rolling window stays under a provider cap
 * (e.g. GROQ's free-tier 7000 ITPM). Pacing is a pure sleep — no cost.
 */
export class RatePacer {
  private history: { at: number; tokens: number }[] = [];

  constructor(private cap: number, private windowMs = 60_000, private now: () => number = Date.now) {}

  record(tokens: number): void {
    this.prune();
    this.history.push({ at: this.now(), tokens });
  }

  /** Milliseconds to wait before sending `nextTokens`, 0 if no delay needed. */
  waitMs(nextTokens: number): number {
    this.prune();
    // Nothing sent in this window yet: there is nothing to pace against.
    // Counting nextTokens alone made the first request of a session sleep for
    // its own size when the base prompt (system + tool schemas) exceeded the
    // budget — ~28s before the model was even called.
    if (this.history.length === 0) return 0;
    let sum = nextTokens;
    for (const h of this.history) sum += h.tokens;
    if (sum <= this.cap) return 0;
    // A single request bigger than the whole budget can never fit; waiting
    // cannot shrink it, so send now and let the provider's 429 path decide.
    if (nextTokens > this.cap) return 0;
    // Drop the oldest usage until the remaining window fits, then wait exactly
    // until the last dropped record ages out.
    let excess = sum - this.cap;
    for (const h of this.history) {
      excess -= h.tokens;
      if (excess <= 0) {
        const wait = h.at + this.windowMs - this.now();
        return Math.max(0, Math.min(this.windowMs, Math.ceil(wait)));
      }
    }
    return this.windowMs;
  }

  private prune(): void {
    const cutoff = this.now() - this.windowMs;
    this.history = this.history.filter((h) => h.at > cutoff);
  }
}

/** Sleep guard; if a delay is computed, await it abortably. */
export async function paceWait(pacer: RatePacer | null, tokens: number, signal?: AbortSignal): Promise<void> {
  if (!pacer) return;
  const ms = pacer.waitMs(tokens);
  if (ms <= 0) return;
  await sleepAbortable(ms, signal ?? new AbortController().signal);
}