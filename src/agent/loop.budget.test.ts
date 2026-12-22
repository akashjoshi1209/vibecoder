// Configurable execution budgets: config.json propagation, per-task override
// precedence, invalid-value fallbacks, timeouts that interrupt in-flight
// provider/tool work, approval time excluded from the budget, and cancellation
// staying distinct from timeout.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "./loop";
import { FALLBACK_CONFIG, loadConfig } from "../config";
import { resolvePermissions } from "../permissions";
import { registerTool, type ToolContext } from "../tools/registry";
import { ApprovalRequiredError } from "../tools/approval";
import "../tools/bash";
import type { ChatChunk, ChatOptions, StreamResult } from "../llm/types";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vc-budget-"));
  delete process.env.VIBECODER_CONFIG;
  delete process.env.VIBECODER_SESSION_DIR;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VIBECODER_CONFIG;
  delete process.env.VIBECODER_SESSION_DIR;
});

registerTool({
  definition: {
    type: "function",
    function: { name: "budget_probe", description: "probe", parameters: { type: "object", properties: {} } },
  },
  async run(_args, ctx: ToolContext): Promise<string> {
    return ctx.signal?.aborted ? "probe:aborted" : "probe:ok";
  },
});

registerTool({
  definition: {
    type: "function",
    function: { name: "budget_needs_approval", description: "asks for consent once", parameters: { type: "object", properties: {} } },
  },
  async run(_args, ctx: ToolContext): Promise<string> {
    if (ctx.approval?.tool !== "budget_needs_approval") {
      throw new ApprovalRequiredError("budget_needs_approval", "needs consent for test");
    }
    return "consented:ok";
  },
});

registerTool({
  definition: {
    type: "function",
    function: { name: "budget_stubborn", description: "ignores its abort signal forever", parameters: { type: "object", properties: {} } },
  },
  async run(): Promise<string> {
    return new Promise<string>(() => {});
  },
});

type Provider = (opts: ChatOptions, onChunk: (c: ChatChunk) => void) => Promise<StreamResult>;

/** Write a standalone VIBECODER_CONFIG file (full takeover) with budget overrides. */
function useConfig(over: Record<string, unknown> = {}): void {
  const file = join(dir, "budget-config.json");
  writeFileSync(
    file,
    JSON.stringify({
      provider: "stub",
      model: "stub-model",
      providers: {
        stub: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "", models: ["stub-model"] },
      },
      permissions: { destructive: "allow", network: "allow", filesystem: "full", exposeSecrets: false },
      ...over,
    }),
  );
  process.env.VIBECODER_CONFIG = file;
}

function toolCtx(cwd = dir): ToolContext {
  return {
    cwd,
    permissions: resolvePermissions(
      { permissions: { destructive: "allow", network: "allow", filesystem: "full", exposeSecrets: false } },
      cwd,
    ),
  };
}

const toolCalls = (tool: string) => [{ id: `c_${Math.random().toString(36).slice(2)}`, name: tool, arguments: "{}" }];

const textProvider = (text: string, delayMs = 0): Provider => async (_o, onChunk) => {
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  onChunk({ content: text });
  return { text, toolCalls: [], finishReason: "stop" };
};

const alwaysToolProvider = (tool: string): Provider => async () => ({
  text: "",
  toolCalls: toolCalls(tool),
  finishReason: "tool_calls",
});

function toolThenText(tool: string, text: string): Provider {
  let n = 0;
  return async (_o, onChunk) => {
    if (n++ === 0) return { text: "", toolCalls: toolCalls(tool), finishReason: "tool_calls" };
    onChunk({ content: text });
    return { text, toolCalls: [], finishReason: "stop" };
  };
}

/** First call issues a tool call, every later call never settles. */
function toolThenHang(tool: string): Provider {
  let n = 0;
  return async () => {
    if (n++ === 0) return { text: "", toolCalls: toolCalls(tool), finishReason: "tool_calls" };
    return new Promise<StreamResult>(() => {});
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("runAgent — configurable execution budgets", () => {
  test("propagates maxSteps and maxTurnTimeMs from config.json", async () => {
    useConfig({ maxSteps: 2, maxTurnTimeMs: 60 });
    const cfg = await loadConfig();
    expect(cfg.maxSteps).toBe(2);
    expect(cfg.maxTurnTimeMs).toBe(60);

    // No per-task maxSteps: the configured 2 steps apply.
    const stepRes = await runAgent(
      { provider: alwaysToolProvider("budget_probe"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      {},
    );
    expect(stepRes.finishReason).toBe("max_steps");
    expect(stepRes.steps).toBe(2);

    // No per-task maxTurnTimeMs: the configured 60ms budget applies to a hanging provider.
    const t0 = Date.now();
    const timeRes = await runAgent(
      { provider: async () => new Promise<StreamResult>(() => {}), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      {},
    );
    expect(timeRes.finishReason).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("per-task overrides take precedence over config.json", async () => {
    useConfig({ maxSteps: 2, maxTurnTimeMs: 5000 });

    const stepRes = await runAgent(
      { provider: alwaysToolProvider("budget_probe"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      { maxSteps: 4 },
    );
    expect(stepRes.steps).toBe(4);
    expect(stepRes.finishReason).toBe("max_steps");

    const t0 = Date.now();
    const fastTimeout = await runAgent(
      { provider: async () => new Promise<StreamResult>(() => {}), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      { maxTurnTimeMs: 60 },
    );
    expect(fastTimeout.finishReason).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(2000);

    // Explicit 0 on the task disables even a configured timeout.
    useConfig({ maxTurnTimeMs: 60 });
    const slow = await runAgent(
      { provider: textProvider("slow ok", 150), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      { maxTurnTimeMs: 0 },
    );
    expect(slow.finishReason).toBe("stop");
    expect(slow.finalText).toBe("slow ok");
  });

  test("invalid budget overrides fall back to the configured value", async () => {
    useConfig({ maxSteps: 2, maxTurnTimeMs: 60 });

    for (const bad of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await runAgent(
        { provider: alwaysToolProvider("budget_probe"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
        { maxSteps: bad as number },
      );
      expect(res.finishReason).toBe("max_steps");
      expect(res.steps).toBe(2);
    }

    // Fractional values are floored to a whole step.
    const frac = await runAgent(
      { provider: alwaysToolProvider("budget_probe"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      { maxSteps: 1.9 },
    );
    expect(frac.finishReason).toBe("max_steps");
    expect(frac.steps).toBe(1);

    for (const bad of [Number.NaN, -10, Number.POSITIVE_INFINITY]) {
      const res = await runAgent(
        { provider: async () => new Promise<StreamResult>(() => {}), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
        { maxTurnTimeMs: bad as number },
      );
      expect(res.finishReason).toBe("timeout");
    }
  });

  test("timeout interrupts an in-flight provider request and aborts its signal", async () => {
    const seen: { signal?: AbortSignal } = {};
    const doneReasons: (string | null | undefined)[] = [];
    const t0 = Date.now();
    const res = await runAgent(
      {
        provider: (opts) => {
          seen.signal = opts.signal;
          // Provider ignores the signal and never settles.
          return new Promise<StreamResult>(() => {});
        },
        systemPrompt: "t",
        model: "m",
        initialMessages: [{ role: "user", content: "go" }],
        toolCtx: toolCtx(),
      },
      { maxTurnTimeMs: 60, onDone: (r) => doneReasons.push(r.finishReason) },
    );
    const elapsed = Date.now() - t0;
    expect(res.finishReason).toBe("timeout");
    expect(res.aborted).toBe(false);
    expect(res.finalText).toContain("time budget");
    expect(doneReasons).toEqual(["timeout"]);
    expect(seen.signal?.aborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(2000);
  });

  test("timeout interrupts a long-running shell command", async () => {
    let calls = 0;
    const provider: Provider = async (_o, onChunk) => {
      if (calls++ === 0) {
        return { text: "", toolCalls: [{ id: "b1", name: "bash", arguments: JSON.stringify({ command: "sleep 5" }) }], finishReason: "tool_calls" };
      }
      onChunk({ content: "should not get here" });
      return { text: "should not get here", toolCalls: [], finishReason: "stop" };
    };
    const t0 = Date.now();
    const res = await runAgent(
      {
        provider,
        systemPrompt: "t",
        model: "m",
        initialMessages: [{ role: "user", content: "sleep" }],
        toolCtx: toolCtx(),
      },
      { maxTurnTimeMs: 250 },
    );
    const elapsed = Date.now() - t0;
    expect(res.finishReason).toBe("timeout");
    expect(res.finalText).not.toContain("should not get here");
    // The 5s sleep did not hold the turn open.
    expect(elapsed).toBeLessThan(3000);
  });

  test("timeout still ends the turn when a tool ignores its signal", async () => {
    const t0 = Date.now();
    const res = await runAgent(
      {
        provider: toolThenText("budget_stubborn", "should not get here"),
        systemPrompt: "t",
        model: "m",
        initialMessages: [{ role: "user", content: "hang in tool" }],
        toolCtx: toolCtx(),
      },
      { maxTurnTimeMs: 60 },
    );
    expect(res.finishReason).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("approval waiting time is excluded from the turn budget", async () => {
    useConfig();

    // Interactive approval: the prompt sleeps past the 80ms budget, yet the
    // turn must not time out while the human decides.
    const interactive = await runAgent(
      { provider: toolThenText("budget_probe", "approved-ok"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      {
        maxTurnTimeMs: 80,
        confirmTool: async () => {
          await sleep(200);
          return true;
        },
      },
    );
    expect(interactive.finishReason).toBe("stop");
    expect(interactive.finalText).toBe("approved-ok");

    // Permission-model approval (ApprovalRequiredError path) is paused too.
    const reasons: (string | undefined)[] = [];
    const gated = await runAgent(
      { provider: toolThenText("budget_needs_approval", "consented-done"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      {
        maxTurnTimeMs: 80,
        confirmTool: async (_name, _args, reason) => {
          reasons.push(reason);
          await sleep(200);
          return true;
        },
      },
    );
    // First prompt is the /approve-style gate (no reason), second is the
    // permission-model request carrying the tool's reason.
    expect(reasons).toEqual([undefined, "needs consent for test"]);
    expect(gated.finishReason).toBe("stop");
    expect(gated.finalText).toBe("consented-done");
  });

  test("the budget clock resumes after approval and still times out a hung call", async () => {
    useConfig();
    const t0 = Date.now();
    const res = await runAgent(
      { provider: toolThenHang("budget_probe"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      {
        maxTurnTimeMs: 120,
        confirmTool: async () => {
          await sleep(180);
          return true;
        },
      },
    );
    const elapsed = Date.now() - t0;
    expect(res.finishReason).toBe("timeout");
    // 180ms approval + ~120ms of active budget: approval time did not count,
    // but the remaining budget was re-armed after the prompt returned.
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(3000);
  });

  test("user cancellation is reported as aborted, not timeout", async () => {
    const ac = new AbortController();
    const doneReasons: (string | null | undefined)[] = [];
    const resP = runAgent(
      {
        provider: () => new Promise<StreamResult>(() => {}),
        systemPrompt: "t",
        model: "m",
        initialMessages: [{ role: "user", content: "go" }],
        toolCtx: toolCtx(),
        signal: ac.signal,
      },
      { maxTurnTimeMs: 5000, onDone: (r) => doneReasons.push(r.finishReason) },
    );
    setTimeout(() => ac.abort(), 30);
    const res = await resP;
    expect(res.aborted).toBe(true);
    expect(res.finishReason).toBe("aborted");
    expect(res.finalText).toBe("\n[interrupted]");
    expect(doneReasons).toEqual(["aborted"]);

    const pre = new AbortController();
    pre.abort();
    const preRes = await runAgent(
      { provider: textProvider("never"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx(), signal: pre.signal },
      { maxTurnTimeMs: 5000 },
    );
    expect(preRes.aborted).toBe(true);
    expect(preRes.finishReason).toBe("aborted");
  });

  test("defaults stay backward compatible: 40 steps, no timeout unless configured", async () => {
    expect(FALLBACK_CONFIG.maxSteps).toBe(40);
    expect(FALLBACK_CONFIG.maxTurnTimeMs).toBeUndefined();
    const cfg = await loadConfig();
    expect(cfg.maxTurnTimeMs ?? undefined).toBeUndefined();

    const res = await runAgent(
      { provider: textProvider("hello"), systemPrompt: "t", model: "m", initialMessages: [{ role: "user", content: "go" }], toolCtx: toolCtx() },
      {},
    );
    expect(res.finalText).toBe("hello");
    expect(res.aborted).toBe(false);
    expect(res.finishReason).toBe("stop");
  });
});
