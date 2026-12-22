// Two contract changes that came out of the "cannot build websites" diagnosis:
//
// 1. A 429 whose reset window is minutes-to-hours (daily/hourly token quotas,
//    e.g. Groq TPD) must fail FAST as a typed RateLimitError instead of
//    sleeping through three pointless retries.
// 2. The agent loop must (a) surface the provider's own error text instead of
//    a bare "LLM call failed", and (b) offer onProviderFailover a chance to
//    continue the turn on another configured provider.
import { describe, expect, test, afterEach } from "bun:test";
import { OpenAICompatibleProvider } from "../llm/providers/openai-compatible";
import { ContextTooLargeError, RateLimitError, type ProviderConfig } from "../llm/types";
import { runAgent } from "./loop";
import type { ToolContext } from "../tools/registry";
import type { ChatOptions, ChatChunk, StreamResult } from "../llm/types";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const cfg: ProviderConfig = {
  type: "openai-compatible",
  baseURL: "https://api.groq.com/openai/v1",
  apiKeyEnv: "GROQ_API_KEY",
  models: [],
};

// Real Groq daily-quota (TPD) body: the reset is 27 minutes away — nothing an
// in-process retry can outlast.
const TPD_BODY =
  '{"error":{"message":"Rate limit reached for model `qwen/qwen3.8-27b` on tokens per day (TPD): Limit 200000, Used 199314, Requested 4488. Please try again in 27m22.464s.","type":"tokens","code":"rate_limit_exceeded"}}';

describe("openai-compatible: daily-quota 429 fails fast", () => {
  test("long-window 429 throws RateLimitError on the first response (no retry sleeps)", async () => {
    process.env.GROQ_API_KEY = "test";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return {
        status: 429,
        ok: false,
        text: async () => TPD_BODY,
        body: null,
      } as any;
    }) as any;
    const p = new OpenAICompatibleProvider(cfg);
    let err: any;
    try {
      await p.streamChat({ model: "qwen/qwen3.8-27b", messages: [{ role: "user", content: "hi" }] }, () => {});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.longWindow).toBe(true);
    expect(err.message).toContain("TPD");
    // Fail fast: exactly one HTTP call, not maxAttempts sleeps and re-fetches.
    expect(calls).toBe(1);
  }, 20_000);

  test("short-window 429 still retries in-process and ends as a generic error", async () => {
    process.env.GROQ_API_KEY = "test";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return {
        status: 429,
        ok: false,
        headers: new Headers(),
        text: async () => "Rate limit reached. Please try again in 0.5s.",
        body: null,
      } as any;
    }) as any;
    const p = new OpenAICompatibleProvider(cfg);
    let err: any;
    try {
      await p.streamChat({ model: "m", messages: [{ role: "user", content: "hi" }] }, () => {});
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeInstanceOf(RateLimitError);
    expect(err.message).toContain("after 3 attempts");
    expect(calls).toBe(3);
  }, 20_000);
});

// ── loop failover ────────────────────────────────────────────────────────────

function failingProvider(msg: string) {
  return async (_opts: ChatOptions, _onChunk: (c: ChatChunk) => void): Promise<StreamResult> => {
    throw new Error(msg);
  };
}

function okProvider(text: string) {
  return async (_opts: ChatOptions, onChunk: (c: ChatChunk) => void): Promise<StreamResult> => {
    onChunk({ content: text });
    return { text, toolCalls: [], finishReason: "stop" };
  };
}

const toolCtx: ToolContext = { cwd: "/tmp" };
const base = {
  systemPrompt: "test",
  model: "primary-model",
  initialMessages: [{ role: "user" as const, content: "build something" }],
  toolCtx,
};

describe("runAgent — error surfacing and provider failover", () => {
  test("final message includes the provider's own error", async () => {
    const result = await runAgent(
      { ...base, provider: failingProvider("Rate limited (HTTP 429): tokens per day (TPD) exceeded") },
      { maxSteps: 10 },
    );
    expect(result.finalText).toContain("consecutive LLM failures");
    expect(result.finalText).toContain("TPD");
  });

  test("failover switches providers mid-turn and reports the new model", async () => {
    let switches = 0;
    const failover = async () => {
      switches++;
      return { provider: okProvider("finished on the fallback"), model: "fallback-model" };
    };
    const result = await runAgent(
      { ...base, provider: failingProvider("quota exhausted"), onProviderFailover: failover },
      { maxSteps: 10 },
    );
    expect(switches).toBe(1);
    expect(result.finalText).toBe("finished on the fallback");
    expect(result.failoverTo).toBe("fallback-model");
  });

  test("long rate-limit window fails over on the FIRST failure, not the third", async () => {
    let switches = 0;
    let attempts = 0;
    const rateLimited = async (
      _o: ChatOptions,
      _c: (c: ChatChunk) => void,
    ): Promise<StreamResult> => {
      attempts++;
      throw new RateLimitError(429, "Rate limited (HTTP 429): TPD exceeded. Try again in 27m22s.", true);
    };
    // The provider throws a long-window RateLimitError; the loop must call the
    // failover hook immediately after that single failed step.
    const failover = async () => {
      switches++;
      return { provider: okProvider("recovered"), model: "fallback-model" };
    };
    const flaky = async (
      o: ChatOptions,
      c: (c: ChatChunk) => void,
    ): Promise<StreamResult> => {
      // First call: long-window 429. Afterwards the (already switched-to)
      // fallback answers; this provider is never consulted again.
      if (attempts === 0) return rateLimited(o, c);
      attempts++;
      return okProvider("recovered")(o, c);
    };
    const result = await runAgent(
      { ...base, provider: flaky, onProviderFailover: failover },
      { maxSteps: 10 },
    );
    // One primary attempt, one failover, then success on the fallback.
    expect(attempts).toBe(1);
    expect(switches).toBe(1);
    expect(result.finalText).toBe("recovered");
    expect(result.failoverTo).toBe("fallback-model");
  });

  test("without onProviderFailover the turn still ends with the surfaced error", async () => {
    const result = await runAgent(
      { ...base, provider: failingProvider("network unreachable") },
      { maxSteps: 10 },
    );
    expect(result.finalText).toContain("network unreachable");
    expect(result.failoverTo).toBeUndefined();
  });

  test("chained failover: when the side switched to also fails, the next candidate is tried", async () => {
    // heavy (long-window 429) → chat (long-window 429) → local model answers.
    const longLimited = async (): Promise<StreamResult> => {
      throw new RateLimitError(429, "Rate limited (HTTP 429): TPD exceeded. Try again in 32m.", true);
    };
    const tried: string[] = ["heavy-model"];
    const offered: string[] = [];
    const failover = async () => {
      offered.push(tried.length === 1 ? "chat-model" : "local-model");
      if (tried.length === 1) {
        tried.push("chat-model");
        return { provider: longLimited, model: "chat-model" };
      }
      tried.push("local-model");
      return { provider: okProvider("finished locally"), model: "local-model" };
    };
    const result = await runAgent(
      { ...base, provider: longLimited, model: "heavy-model", onProviderFailover: failover },
      { maxSteps: 10 },
    );
    expect(offered).toEqual(["chat-model", "local-model"]);
    expect(result.failoverTo).toBe("local-model");
    expect(result.finalText).toBe("finished locally");
  });

  test("long rate-limit with no fallback left stops at once instead of retrying the exhausted endpoint", async () => {
    let calls = 0;
    let switches = 0;
    const rateLimited = async (): Promise<StreamResult> => {
      calls++;
      throw new RateLimitError(429, "Rate limited (HTTP 429): TPD exceeded. Try again in 32m.", true);
    };
    const result = await runAgent(
      {
        ...base,
        provider: rateLimited,
        onProviderFailover: async () => {
          switches++;
          // One other side exists; after it fails too the caller has no candidates.
          return switches === 1 ? { provider: rateLimited, model: "other-model" } : null;
        },
      },
      { maxSteps: 10 },
    );
    // one call on the primary, one on the switched-to side, then stop — no
    // third, fourth or fifth request to models that are both out of quota.
    expect(calls).toBe(2);
    expect(result.finalText).toContain("no other model left to try");
    expect(result.finalText).toContain("TPD");
  });
});

describe("runAgent — failover adopts the new side's limits", () => {
  const longWindow = async (): Promise<StreamResult> => {
    throw new RateLimitError(429, "Rate limited (HTTP 429): TPD exceeded. Try again in 32m.", true);
  };

  test("a side whose cap cannot fit the prompt is skipped after one 413, and the next side runs uncapped", async () => {
    // ~600 estimated tokens: untrimmable, and alone larger than the chat cap below.
    const longSystem = "word ".repeat(400);
    let chatCalls = 0;
    const chatSide = async (): Promise<StreamResult> => {
      chatCalls++;
      throw new ContextTooLargeError(413, "Request too large (HTTP 413): input tokens per minute (ITPM): Limit 100, Requested 650");
    };
    let localSeen: ChatOptions | undefined;
    const localSide = async (opts: ChatOptions, onChunk: (c: ChatChunk) => void): Promise<StreamResult> => {
      localSeen = opts;
      onChunk({ content: "finished locally" });
      return { text: "finished locally", toolCalls: [], finishReason: "stop" };
    };
    const reasons: string[] = [];
    const result = await runAgent(
      {
        ...base,
        provider: longWindow,
        systemPrompt: longSystem,
        noTools: true,
        onProviderFailover: async (why) => {
          reasons.push(why);
          if (reasons.length === 1) {
            return { provider: chatSide, model: "chat-model", maxInputTokens: 100000, maxInputTokensPerMinute: 100 };
          }
          return { provider: localSide, model: "local-model" };
        },
      },
      { maxSteps: 5 },
    );
    expect(reasons).toEqual(["rate limit", "context too large"]);
    // The chat side's per-minute cap (100) cannot fit system + tools: one
    // attempt, then straight on — instead of three identical 413 retries.
    expect(chatCalls).toBe(1);
    expect(result.finalText).toBe("finished locally");
    expect(result.failoverTo).toBe("local-model");
    // The local side has no caps, so nothing was trimmed on the way over.
    expect(localSeen?.messages.map((m) => m.content)).toEqual([longSystem, "build something"]);
  });

  test("adopting the new side's tighter cap trims the messages sent to it", async () => {
    const longHistory = "context ".repeat(1500); // ~3000 estimated tokens
    let seen: ChatOptions | undefined;
    const chatSide = async (opts: ChatOptions, onChunk: (c: ChatChunk) => void): Promise<StreamResult> => {
      seen = opts;
      onChunk({ content: "trimmed answer" });
      return { text: "trimmed answer", toolCalls: [], finishReason: "stop" };
    };
    const result = await runAgent(
      {
        ...base,
        provider: longWindow,
        noTools: true,
        initialMessages: [{ role: "user", content: longHistory }],
        onProviderFailover: async () => ({
          provider: chatSide,
          model: "chat-model",
          maxInputTokens: 900,
          maxInputTokensPerMinute: 900,
        }),
      },
      { maxSteps: 5 },
    );
    expect(result.finalText).toBe("trimmed answer");
    const sent = seen?.messages[seen.messages.length - 1]?.content ?? "";
    expect(sent.length).toBeLessThan(longHistory.length);
    expect(sent.endsWith("…[trimmed]")).toBe(true);
  });

  test("a route capped only per minute is trimmed by that cap too", async () => {
    let seen: ChatOptions | undefined;
    const big = "hello ".repeat(800); // ~1400 estimated tokens
    const provider = async (opts: ChatOptions, onChunk: (c: ChatChunk) => void): Promise<StreamResult> => {
      seen = opts;
      onChunk({ content: "ok" });
      return { text: "ok", toolCalls: [], finishReason: "stop" };
    };
    const result = await runAgent(
      { ...base, provider, noTools: true, maxInputTokensPerMinute: 900, initialMessages: [{ role: "user", content: big }] },
      { maxSteps: 2 },
    );
    expect(result.finalText).toBe("ok");
    const sent = seen?.messages[seen.messages.length - 1]?.content ?? "";
    expect(sent.length).toBeLessThan(big.length);
    expect(sent.endsWith("…[trimmed]")).toBe(true);
  });
});
