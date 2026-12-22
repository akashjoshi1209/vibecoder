import { describe, expect, test, afterEach, beforeEach } from "bun:test";
import { deepMerge, isPlainObject, loadConfig, configPaths, loadJsonFile, validateConfig, FALLBACK_CONFIG } from "./config";
import { resolvePackageFile } from "./paths";
import type { RootConfig } from "./llm/client";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// What `loadConfig` returns with no user file: the shipped package config.json,
// or the hardcoded fallback when the package file is unavailable.
const builtinFile = resolvePackageFile("config.json");
const BUILTIN_CONFIG: RootConfig = builtinFile ? loadJsonFile<RootConfig>(builtinFile) : FALLBACK_CONFIG;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vc-config-test-"));
});

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  delete process.env.VIBECODER_CONFIG;
  delete process.env.VIBECODER_SESSION_DIR;
});

describe("deepMerge", () => {
  test("nested objects merge recursively", () => {
    const merged = deepMerge<Record<string, unknown>>({ a: { b: 1, c: 2 } }, { a: { c: 3, d: 4 } });
    expect(merged.a).toEqual({ b: 1, c: 3, d: 4 });
  });

  test("user (override) arrays replace builtin arrays", () => {
    const merged = deepMerge({ tools: { allow: ["a"] } }, { tools: { allow: ["b", "c"] } } as Record<string, unknown>);
    expect(merged.tools.allow).toEqual(["b", "c"]);
  });

  test("null override values delete keys", () => {
    const merged = deepMerge({ a: { b: 1, c: 2 } }, { a: { b: null } } as Record<string, unknown>);
    expect(merged.a.b).toBeUndefined();
    expect(merged.a.c).toBe(2);
  });

  test("does not mutate either input", () => {
    const base = { a: { b: 1 } };
    const over = { a: { c: 2 } };
    deepMerge(base, over);
    expect(base).toEqual({ a: { b: 1 } });
    expect(over).toEqual({ a: { c: 2 } });
  });
});

describe("isPlainObject", () => {
  test("classifies plain objects and non-objects", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject("x")).toBe(false);
    expect(isPlainObject(new Date())).toBe(false);
  });
});

describe("loadConfig", () => {
  test("uses builtin defaults when no user file exists", async () => {
    process.env.VIBECODER_SESSION_DIR = dir;
    const cfg = await loadConfig();
    expect(cfg.provider).toBe(BUILTIN_CONFIG.provider);
    expect(cfg.model).toBe(BUILTIN_CONFIG.model);
  });

  test("VIBECODER_CONFIG is a full takeover, not a merge", async () => {
    const custom = join(dir, "custom.json");
    writeFileSync(custom, JSON.stringify({
      provider: "groq",
      model: "llama-x",
      providers: {
        groq: {
          type: "openai-compatible",
          baseURL: "https://api.groq.com/openai/v1",
          apiKeyEnv: "GROQ_API_KEY",
          models: ["llama-x"],
        },
      },
    }));
    process.env.VIBECODER_CONFIG = custom;
    const info = configPaths();
    expect(info.effectiveFile).toBe(custom);
    expect(info.merged).toBe(false);
    const cfg = await loadConfig();
    expect(cfg.provider).toBe("groq");
    expect(cfg.model).toBe("llama-x");
  });

  test("reads a config file directly", async () => {
    const custom = join(dir, "direct.json");
    writeFileSync(custom, JSON.stringify({ provider: "openai", model: "gpt-x" }));
    const cfg = await loadConfig(custom);
    expect(cfg.provider).toBe("openai");
    expect(cfg.model).toBe("gpt-x");
  });

  test("user file deep-merges over builtin defaults through the live load path", async () => {
    process.env.VIBECODER_SESSION_DIR = dir;
    writeFileSync(join(dir, "config.json"), JSON.stringify({ model: "merged-model" }));
    const info = configPaths();
    expect(info.merged).toBe(true);
    const cfg = await loadConfig();
    expect(cfg.model).toBe("merged-model");
    expect(cfg.provider).toBe(BUILTIN_CONFIG.provider);
  });

  test("missing user file is tolerated and reported as not merged", async () => {
    process.env.VIBECODER_SESSION_DIR = dir;
    const info = configPaths();
    expect(info.merged).toBe(false);
    expect(info.userFile).toBe(join(dir, "config.json"));
    const cfg = await loadConfig();
    expect(cfg.provider).toBe(BUILTIN_CONFIG.provider);
  });

  test("default permissions are restrictive and workspace-scoped", async () => {
    process.env.VIBECODER_SESSION_DIR = dir;
    const cfg = await loadConfig();
    expect(cfg.permissions?.destructive).toBe("ask");
    expect(cfg.permissions?.network).toBe("deny");
    expect(cfg.permissions?.filesystem).toBe("workspace");
  });

  test("queue auto-approval is disabled by default", async () => {
    process.env.VIBECODER_SESSION_DIR = dir;
    const cfg = await loadConfig();
    expect(cfg.queue?.autoApproveExceptDestructive).toBe(false);
  });
});

describe("execution budget config", () => {
  const base = {
    provider: "groq",
    model: "m",
    providers: {
      groq: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "", models: ["m"] },
    },
  };

  test("validateConfig accepts valid budgets and rejects invalid ones", () => {
    expect(validateConfig({ ...base })).toEqual([]);
    expect(validateConfig({ ...base, maxSteps: 40, maxTurnTimeMs: 5000 })).toEqual([]);
    expect(validateConfig({ ...base, maxSteps: null, maxTurnTimeMs: null })).toEqual([]);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "40"]) {
      expect(validateConfig({ ...base, maxSteps: bad }).some((e) => e.includes("maxSteps"))).toBe(true);
      expect(validateConfig({ ...base, maxTurnTimeMs: bad }).some((e) => e.includes("maxTurnTimeMs"))).toBe(true);
    }
  });

  test("provider contextLength must be a positive integer when set", () => {
    const withOllama = (contextLength: unknown) => ({
      ...base,
      providers: {
        ...base.providers,
        ollama: { type: "ollama", baseURL: "http://127.0.0.1:11434", apiKeyEnv: "", models: ["qwen3.5:9b"], contextLength },
      },
    });
    expect(validateConfig(withOllama(32768))).toEqual([]);
    expect(validateConfig(withOllama(undefined))).toEqual([]);
    expect(validateConfig(withOllama(null))).toEqual([]);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "32768"]) {
      expect(validateConfig(withOllama(bad)).some((e) => e.includes("contextLength"))).toBe(true);
    }
  });

  test("budget values in user config.json persist across reload/restart", async () => {
    process.env.VIBECODER_SESSION_DIR = dir;
    writeFileSync(join(dir, "config.json"), JSON.stringify({ maxSteps: 7, maxTurnTimeMs: 12345 }));
    const first = await loadConfig();
    expect(first.maxSteps).toBe(7);
    expect(first.maxTurnTimeMs).toBe(12345);
    // A fresh load re-reads the file from disk (no in-memory cache), like the next process start.
    const second = await loadConfig();
    expect(second.maxSteps).toBe(7);
    expect(second.maxTurnTimeMs).toBe(12345);
  });
});

describe("validateConfig for rules, hooks, and diagnostics", () => {
  const base = {
    provider: "groq",
    model: "m",
    providers: {
      groq: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "", models: ["m"] },
    },
  };

  test("accepts valid permission rules and rejects malformed ones", () => {
    expect(
      validateConfig({
        ...base,
        permissions: { rules: [{ tool: "bash", match: "npm *", action: "allow" }, { match: "*", action: "deny" }] },
      }),
    ).toEqual([]);
    expect(validateConfig({ ...base, permissions: { rules: "nope" } }).some((e) => e.includes("permissions.rules"))).toBe(true);
    expect(
      validateConfig({ ...base, permissions: { rules: [{ match: "x", action: "maybe" }] } }).some((e) => e.includes("action")),
    ).toBe(true);
    expect(
      validateConfig({ ...base, permissions: { rules: [{ match: "", action: "allow" }] } }).some((e) => e.includes("match")),
    ).toBe(true);
  });

  test("accepts valid shell hooks and flags unknown events or bad matchers", () => {
    expect(
      validateConfig({
        ...base,
        hooks: { beforeTool: [{ matcher: "^bash$", command: "exit 0", timeoutMs: 5000 }], onFinish: [{ command: "echo done" }] },
      }),
    ).toEqual([]);
    expect(
      validateConfig({ ...base, hooks: { beforeTol: [{ command: "x" }] } }).some((e) => e.includes("not a known hook event")),
    ).toBe(true);
    expect(
      validateConfig({ ...base, hooks: { beforeTool: [{ matcher: 5, command: "x" }] } }).some((e) => e.includes("matcher")),
    ).toBe(true);
    expect(
      validateConfig({ ...base, hooks: { beforeTool: [{ command: "x", timeoutMs: 0 }] } }).some((e) => e.includes("timeoutMs")),
    ).toBe(true);
  });

  test("accepts diagnostics config with a command and rejects empty or bad fields", () => {
    expect(validateConfig({ ...base, diagnostics: { command: "bun run typecheck", timeoutMs: 30000 } })).toEqual([]);
    expect(validateConfig({ ...base, diagnostics: {} }).some((e) => e.includes("diagnostics"))).toBe(true);
    expect(validateConfig({ ...base, diagnostics: { command: "x", timeoutMs: -5 } }).some((e) => e.includes("timeoutMs"))).toBe(true);
  });
});
