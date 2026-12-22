import { describe, expect, test } from "bun:test";
import { identityPrompt } from "./self-knowledge";

describe("identityPrompt", () => {
  test("names the routed model and provider", () => {
    const p = identityPrompt("groq", "qwen/qwen3.8-27b");
    expect(p).toContain('"qwen/qwen3.8-27b"');
    expect(p).toContain('"groq"');
    expect(p).toContain("Vibecoder");
    expect(p).toContain("Never claim to be Claude");
  });
});
