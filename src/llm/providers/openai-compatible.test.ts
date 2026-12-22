import { afterEach, describe, expect, test } from "bun:test";
import { OpenAICompatibleProvider } from "./openai-compatible";
import type { ProviderConfig } from "../types";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function sse(lines: string[]): any {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(enc.encode(line + "\n"));
      controller.close();
    },
  });
  return { status: 200, ok: true, body, text: async () => "" };
}

const baseCfg: ProviderConfig = {
  type: "openai-compatible",
  baseURL: "http://127.0.0.1:9/v1",
  apiKeyEnv: "",
  models: ["m"],
};

describe("OpenAICompatibleProvider image input", () => {
  test("maps user images to image_url content parts and leaves plain text messages alone", async () => {
    let body: any;
    globalThis.fetch = (async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      return sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}`,
        "data: [DONE]",
      ]);
    }) as any;
    const p = new OpenAICompatibleProvider(baseCfg);
    const res = await p.streamChat(
      {
        model: "m",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "what is this?", images: ["data:image/png;base64,AAAA"] },
          { role: "assistant", content: "a picture" },
          { role: "user", content: "thanks" },
        ],
      },
      () => {},
    );
    expect(res.text).toBe("ok");
    expect(body.messages[0].content).toBe("sys");
    expect(body.messages[1].content).toEqual([
      { type: "text", text: "what is this?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);
    expect(body.messages[3].content).toBe("thanks");
  });
});
