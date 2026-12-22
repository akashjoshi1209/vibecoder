import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "./loop";
import { resolvePermissions } from "../permissions";
import { registerTool, type ToolContext } from "../tools/registry";
import type { ChatChunk, ChatOptions, StreamResult } from "../llm/types";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vc-chat-tools-"));
  const file = join(dir, "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      provider: "stub",
      model: "stub-model",
      providers: { stub: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "", models: ["stub-model"] } },
      permissions: { destructive: "allow", network: "allow", filesystem: "full", exposeSecrets: false },
    }),
  );
  process.env.VIBECODER_CONFIG = file;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VIBECODER_CONFIG;
});

registerTool({
  definition: { type: "function", function: { name: "chat_tools_probe", description: "probe", parameters: { type: "object", properties: {} } } },
  async run(_args, _ctx: ToolContext): Promise<string> {
    return "ok";
  },
});

function capturing(seen: ChatOptions[]) {
  return async (o: ChatOptions, onChunk: (c: ChatChunk) => void): Promise<StreamResult> => {
    seen.push(o);
    const text = "hey";
    onChunk({ content: text });
    return { text, toolCalls: [], finishReason: "stop", usage: { promptTokens: 12, completionTokens: 2 } };
  };
}

function ctx(): ToolContext {
  return {
    cwd: dir,
    permissions: resolvePermissions(
      { permissions: { destructive: "allow", network: "allow", filesystem: "full", exposeSecrets: false } },
      dir,
    ),
  };
}

describe("runAgent — chat-route requests", () => {
  test("noTools omits tool schemas from the request", async () => {
    const seen: ChatOptions[] = [];
    const res = await runAgent(
      {
        provider: capturing(seen),
        systemPrompt: "sys",
        model: "m",
        initialMessages: [{ role: "user", content: "hello" }],
        toolCtx: ctx(),
        noTools: true,
      },
      {},
    );
    expect(res.finishReason).toBe("stop");
    expect(seen.length).toBe(1);
    expect((seen[0].tools ?? []).length).toBe(0);
  });

  test("tools are sent by default", async () => {
    const seen: ChatOptions[] = [];
    await runAgent(
      {
        provider: capturing(seen),
        systemPrompt: "sys",
        model: "m",
        initialMessages: [{ role: "user", content: "hello" }],
        toolCtx: ctx(),
      },
      {},
    );
    expect((seen[0].tools ?? []).length).toBeGreaterThan(0);
  });

  test("first request is not delayed by a per-minute budget smaller than its own prompt", async () => {
    const seen: ChatOptions[] = [];
    const t0 = Date.now();
    const res = await runAgent(
      {
        provider: capturing(seen),
        systemPrompt: "word ".repeat(200),
        model: "m",
        initialMessages: [{ role: "user", content: "hello" }],
        toolCtx: ctx(),
        maxInputTokensPerMinute: 50,
      },
      {},
    );
    expect(res.finishReason).toBe("stop");
    expect(seen.length).toBe(1);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
