import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_OLLAMA_CONTEXT_LENGTH, OllamaProvider } from "./ollama";
import type { ProviderConfig } from "../types";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function streamResponse(lines: string[]): any {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(enc.encode(line + "\n"));
      controller.close();
    },
  });
  return { status: 200, ok: true, body, text: async () => "" };
}

function captureFetch(): { url?: string; body?: any } {
  const captured: { url?: string; body?: any } = {};
  globalThis.fetch = (async (url: any, init: any) => {
    captured.url = String(url);
    captured.body = JSON.parse(init.body);
    return streamResponse([
      JSON.stringify({ message: { content: "pong" }, done: false }),
      JSON.stringify({ message: { content: "" }, done: true, done_reason: "stop", prompt_eval_count: 12, eval_count: 1 }),
    ]);
  }) as any;
  return captured;
}

const baseCfg: ProviderConfig = {
  type: "ollama",
  baseURL: "http://127.0.0.1:11434",
  apiKeyEnv: "",
  models: ["qwen3.5:9b"],
};

describe("OllamaProvider num_ctx", () => {
  test("sends the default num_ctx so Ollama does not use its 4096-token window", async () => {
    const captured = captureFetch();
    const p = new OllamaProvider(baseCfg);
    const res = await p.streamChat({ model: "qwen3.5:9b", messages: [{ role: "user", content: "ping" }] }, () => {});

    expect(captured.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(captured.body.options.num_ctx).toBe(DEFAULT_OLLAMA_CONTEXT_LENGTH);
    expect(captured.body.think).toBe(false);
    expect(res.text).toBe("pong");
    expect(res.finishReason).toBe("stop");
    expect(res.usage).toEqual({ promptTokens: 12, completionTokens: 1 });
  });

  test("forwards configured contextLength as num_ctx alongside other options", async () => {
    const captured = captureFetch();
    const p = new OllamaProvider({ ...baseCfg, contextLength: 32768 });
    await p.streamChat(
      { model: "qwen3.5:9b", messages: [{ role: "user", content: "ping" }], temperature: 0.7, max_tokens: 64 },
      () => {},
    );

    expect(captured.body.options).toEqual({ num_ctx: 32768, temperature: 0.7, num_predict: 64 });
  });

  test("invalid contextLength falls back to the default", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const captured = captureFetch();
      const p = new OllamaProvider({ ...baseCfg, contextLength: bad });
      await p.streamChat({ model: "qwen3.5:9b", messages: [{ role: "user", content: "ping" }] }, () => {});
      expect(captured.body.options.num_ctx).toBe(DEFAULT_OLLAMA_CONTEXT_LENGTH);
    }
  });

  test("sends attached images as bare base64 on the user message", async () => {
    const captured = captureFetch();
    const p = new OllamaProvider(baseCfg);
    await p.streamChat(
      {
        model: "qwen3.5:9b",
        messages: [{ role: "user", content: "describe", images: ["data:image/png;base64,QUJD"] }],
      },
      () => {},
    );
    expect(captured.body.messages[0].images).toEqual(["QUJD"]);
    expect(captured.body.messages[0].content).toBe("describe");
  });
});
