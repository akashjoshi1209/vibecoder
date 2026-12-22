// Config resolution. Any user can customize vibecoder without touching the
// installed package: settings in ~/.vibecoder/config.json are deep-merged over
// the built-in defaults (the package's config.json). Point VIBECODER_CONFIG at
// a file to take full ownership (that file is used exactly as-is, no merge).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RootConfig } from "./llm/client";
import { resolvePackageFile } from "./paths";
import { writeFileAtomic } from "./atomic-file";

export interface ConfigPaths {
  /** Built-in defaults shipped with the package (null if not found). */
  builtin: string | null;
  /** The file whose contents represent the live config. */
  effectiveFile: string;
  /** The user-owned config file, or null when VIBECODER_CONFIG takes over. */
  userFile: string | null;
  /** True when the live config is built-in defaults merged with a user file. */
  merged: boolean;
}

export const FALLBACK_CONFIG: RootConfig = {
  provider: "groq",
  model: "qwen/qwen3.8-27b",
  providers: {
    groq: {
      type: "openai-compatible",
      baseURL: "https://api.groq.com/openai/v1",
      apiKeyEnv: "GROQ_API_KEY",
      timeoutMs: 240000,
      timeoutIdleMs: 120000,
      models: ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "openai/gpt-oss-20b"],
    },
    nvidia: {
      type: "openai-compatible",
      baseURL: "https://api.nvidia.com/v1",
      apiKeyEnv: "NVIDIA_API_KEY",
      timeoutMs: 240000,
      timeoutIdleMs: 120000,
      models: ["nvidia/nemotron-3-ultra-550b-a55b"],
    },
    ollama: {
      type: "openai-compatible",
      baseURL: "http://127.0.0.1:11434/v1",
      apiKeyEnv: "",
      timeoutMs: 240000,
      timeoutIdleMs: 120000,
      models: ["qwen2.5:1.5b", "llama3.1"],
    },
  },
  permissions: {
    destructive: "allow",
    network: "allow",
    filesystem: "full",
    /** Withhold *_API_KEY / *_TOKEN / *_SECRET from spawned child processes so
     *  `printenv GROQ_API_KEY` inside bash cannot exfiltrate credentials.
     *  Set true only when a task genuinely needs those vars in a subprocess. */
    exposeSecrets: false,
  },
  /** Optional estimated spend guard in USD. Requires known rates and reported
   *  usage; a response may still exceed the estimate. Default: undefined. */
  maxCostUsd: undefined,
  /** Max characters of shell output returned to the model per call (default 30000).
   *  Overlong output is trimmed from the middle, keeping the head (first errors)
   *  and tail (summary). Raise this for monorepo builds and full test runs.
   *  VIBECODER_MAX_OUTPUT overrides it per-run. */
  maxToolOutputChars: 30000,
  /** Maximum number of steps the agent will execute in a single turn. Default 40.
   *  Set to a lower value to limit agent work per turn; set to null/undefined to use
   *  the default. Does not include the system prompt or the first user message.
   *  Does not count toward maxCostUsd. */
  maxSteps: 40,
  /** Maximum time in milliseconds a single turn may run before being terminated.
   *  Set to a positive number to enable a time limit; set to null to disable the
   *  timeout entirely. Does not count time spent waiting for human approval.
   *  Does not count toward maxCostUsd. */
  maxTurnTimeMs: undefined,
};

export function userConfigFile(): string {
  const sessionDir = process.env.VIBECODER_SESSION_DIR;
  if (sessionDir) return join(sessionDir, "config.json");
  return join(homedir(), ".vibecoder", "config.json");
}

export function configPaths(): ConfigPaths {
  const envConfig = process.env.VIBECODER_CONFIG;
  if (envConfig) {
    return { builtin: null, effectiveFile: envConfig, userFile: null, merged: false };
  }
  const builtin = resolvePackageFile("config.json");
  const userFile = userConfigFile();
  if (existsSync(userFile)) {
    return { builtin, effectiveFile: userFile, userFile, merged: true };
  }
  return { builtin, effectiveFile: builtin ?? userFile, userFile, merged: false };
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Validate a config object. Returns an array of human-readable error messages
 *  (empty when valid). Checks only structural rules that would cause runtime
 *  crashes if violated. */
export function validateConfig(cfg: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(cfg)) {
    errors.push("config must be a JSON object (top-level {})");
    return errors;
  }
  const o = cfg as Record<string, unknown>;
  if (typeof o.provider !== "string" || !o.provider) {
    errors.push("config.provider must be a non-empty string (e.g. \"groq\", \"ollama\")");
  }
  if (typeof o.model !== "string" || !o.model) {
    errors.push("config.model must be a non-empty string");
  }
  if (!isPlainObject(o.providers)) {
    errors.push("config.providers must be an object mapping provider names to config");
  } else {
    const providers = o.providers as Record<string, unknown>;
    if (typeof o.provider === "string" && o.provider && !Object.prototype.hasOwnProperty.call(providers, o.provider)) {
      errors.push(`config.provider references unknown provider "${o.provider}"`);
    }
    for (const name of Object.keys(providers)) {
      const p = providers[name];
      if (!isPlainObject(p)) {
        errors.push(`providers."${name}" must be an object`);
        continue;
      }
      const pc = p as Record<string, unknown>;
      if (typeof pc.type !== "string" || !pc.type) {
        errors.push(`providers."${name}".type must be a non-empty string (e.g. "openai-compatible" or "anthropic")`);
      }
      if (typeof pc.baseURL !== "string" || !pc.baseURL) {
        errors.push(`providers."${name}".baseURL must be a non-empty string`);
      }
      if (typeof pc.apiKeyEnv !== "string") {
        errors.push(`providers."${name}".apiKeyEnv must be a string (can be empty for local providers like ollama)`);
      }
      // Bind to a local so the array check narrows for the next line; testing
      // pc.models directly left it as `unknown` and the guard never applied.
      const models: unknown = pc.models;
      if (!Array.isArray(models) || !models.length) {
        errors.push(`providers."${name}".models must be a non-empty array of model IDs`);
      } else if (!models.every((m: unknown) => typeof m === "string")) {
        errors.push(`providers."${name}".models must all be strings`);
      }
      if (pc.contextLength !== undefined && pc.contextLength !== null && (typeof pc.contextLength !== "number" || !Number.isInteger(pc.contextLength) || pc.contextLength < 1)) {
        errors.push(`providers."${name}".contextLength must be a positive integer in tokens (Ollama num_ctx; omit for the default)`);
      }
    }
    if (isPlainObject(o.routing)) {
      for (const key of ["chatProvider", "heavyProvider", "offlineProvider"] as const) {
        const providerName = o.routing[key];
        if (typeof providerName === "string" && providerName && !Object.prototype.hasOwnProperty.call(providers, providerName)) {
          errors.push(`config.routing.${key} references unknown provider "${providerName}"`);
        }
      }
    }
  }
  if (o.routing !== undefined) {
    if (!isPlainObject(o.routing)) {
      errors.push("config.routing must be an object");
    } else {
      const r = o.routing as Record<string, unknown>;
      if (typeof r.strategy !== "string" || !["keyword", "hybrid"].includes(r.strategy as string)) {
        errors.push(`config.routing.strategy must be "keyword" or "hybrid"`);
      }
      for (const key of ["chatProvider", "chatModel", "heavyProvider", "heavyModel"] as const) {
        if (r[key] !== undefined && (typeof r[key] !== "string" || !r[key])) {
          errors.push(`config.routing.${key} must be a non-empty string when set`);
        }
      }
    }
  }
  if (o.temperature !== undefined && (typeof o.temperature !== "number" || !isFinite(o.temperature) || o.temperature < 0 || o.temperature > 2)) {
    errors.push("config.temperature must be a number between 0 and 2");
  }
  if (o.maxInputTokens !== undefined && (typeof o.maxInputTokens !== "number" || !isFinite(o.maxInputTokens) || o.maxInputTokens < 1)) {
    errors.push("config.maxInputTokens must be a positive number");
  }
  if (o.maxInputTokensPerMinute !== undefined && (typeof o.maxInputTokensPerMinute !== "number" || !isFinite(o.maxInputTokensPerMinute) || o.maxInputTokensPerMinute < 1)) {
    errors.push("config.maxInputTokensPerMinute must be a positive number");
  }
  if (o.maxCostUsd !== undefined && (typeof o.maxCostUsd !== "number" || !isFinite(o.maxCostUsd) || o.maxCostUsd < 0)) {
    errors.push("config.maxCostUsd must be a non-negative number (e.g. 5 for a $5 cap)");
  }
  if (o.maxSteps !== undefined && o.maxSteps !== null && (typeof o.maxSteps !== "number" || !Number.isInteger(o.maxSteps) || o.maxSteps < 1)) {
    errors.push("config.maxSteps must be a positive integer (e.g. 40; omit or null uses the default 40)");
  }
  if (o.maxTurnTimeMs !== undefined && o.maxTurnTimeMs !== null && (typeof o.maxTurnTimeMs !== "number" || !Number.isInteger(o.maxTurnTimeMs) || o.maxTurnTimeMs < 1)) {
    errors.push("config.maxTurnTimeMs must be a positive integer in milliseconds (omit or null disables the timeout)");
  }
  if (o.permissions !== undefined) {
    if (!isPlainObject(o.permissions)) {
      errors.push("config.permissions must be an object");
    } else {
      const p = o.permissions as Record<string, unknown>;
      if (p.destructive !== undefined && !["allow", "ask", "deny"].includes(p.destructive as string)) {
        errors.push('config.permissions.destructive must be "allow", "ask", or "deny"');
      }
      if (p.network !== undefined && !["allow", "deny"].includes(p.network as string)) {
        errors.push('config.permissions.network must be "allow" or "deny"');
      }
      if (p.filesystem !== undefined && !["workspace", "full"].includes(p.filesystem as string)) {
        errors.push('config.permissions.filesystem must be "workspace" or "full"');
      }
      if (p.exposeSecrets !== undefined && typeof p.exposeSecrets !== "boolean") {
        errors.push("config.permissions.exposeSecrets must be true or false");
      }
      if (p.rules !== undefined) {
        if (!Array.isArray(p.rules)) {
          errors.push("config.permissions.rules must be an array of { tool?, match, action }");
        } else {
          p.rules.forEach((r: unknown, i: number) => {
            const rule = r as Record<string, unknown> | null;
            if (!isPlainObject(rule)) {
              errors.push(`config.permissions.rules[${i}] must be an object`);
              return;
            }
            if (rule.action !== "allow" && rule.action !== "deny") {
              errors.push(`config.permissions.rules[${i}].action must be "allow" or "deny"`);
            }
            if (typeof rule.match !== "string" || !rule.match) {
              errors.push(`config.permissions.rules[${i}].match must be a non-empty glob string`);
            }
            if (rule.tool !== undefined && typeof rule.tool !== "string") {
              errors.push(`config.permissions.rules[${i}].tool must be a string when set`);
            }
          });
        }
      }
    }
  }
  if (o.hooks !== undefined) {
    if (!isPlainObject(o.hooks)) {
      errors.push("config.hooks must be an object mapping event names to hook arrays");
    } else {
      const kinds = ["beforePrompt", "beforeTool", "afterTool", "afterStep", "onFinish"];
      for (const [kind, list] of Object.entries(o.hooks as Record<string, unknown>)) {
        if (!kinds.includes(kind)) {
          errors.push(`config.hooks."${kind}" is not a known hook event (${kinds.join(", ")})`);
          continue;
        }
        if (!Array.isArray(list)) {
          errors.push(`config.hooks.${kind} must be an array of { command, matcher?, timeoutMs? }`);
          continue;
        }
        list.forEach((h: unknown, i: number) => {
          const hook = h as Record<string, unknown> | null;
          if (!isPlainObject(hook) || typeof hook.command !== "string" || !hook.command.trim()) {
            errors.push(`config.hooks.${kind}[${i}].command must be a non-empty string`);
            return;
          }
          if (hook.matcher !== undefined && typeof hook.matcher !== "string") {
            errors.push(`config.hooks.${kind}[${i}].matcher must be a regex string when set`);
          }
          if (hook.timeoutMs !== undefined && (typeof hook.timeoutMs !== "number" || !Number.isFinite(hook.timeoutMs) || hook.timeoutMs < 1)) {
            errors.push(`config.hooks.${kind}[${i}].timeoutMs must be a positive number`);
          }
        });
      }
    }
  }
  if (o.diagnostics !== undefined) {
    const dg = o.diagnostics as Record<string, unknown> | null;
    if (!isPlainObject(dg) || typeof dg.command !== "string" || !dg.command.trim()) {
      errors.push("config.diagnostics must be an object with a non-empty command string");
    } else if (dg.timeoutMs !== undefined && (typeof dg.timeoutMs !== "number" || !Number.isFinite(dg.timeoutMs) || dg.timeoutMs < 1)) {
      errors.push("config.diagnostics.timeoutMs must be a positive number");
    }
  }
  if (o.plugins !== undefined) {
    if (!Array.isArray(o.plugins) || o.plugins.some((p) => typeof p !== "string" || !p)) {
      errors.push('config.plugins must be an array of non-empty strings (entry files or package dirs)');
    }
  }
  if (o.mcpServers !== undefined) {
    if (!isPlainObject(o.mcpServers)) {
      errors.push("config.mcpServers must be an object mapping server names to spawn specs");
    } else {
      for (const [name, spec] of Object.entries(o.mcpServers as Record<string, unknown>)) {
        if (!isPlainObject(spec) || typeof (spec as Record<string, unknown>).command !== "string" || !(spec as Record<string, unknown>).command) {
          errors.push(`config.mcpServers."${name}".command must be a non-empty string`);
          continue;
        }
        const s = spec as Record<string, unknown>;
        if (s.args !== undefined && (!Array.isArray(s.args) || s.args.some((a) => typeof a !== "string"))) {
          errors.push(`config.mcpServers."${name}".args must be an array of strings`);
        }
        if (s.env !== undefined && !isPlainObject(s.env)) {
          errors.push(`config.mcpServers."${name}".env must be an object`);
        }
        if (s.timeoutMs !== undefined && (typeof s.timeoutMs !== "number" || !Number.isFinite(s.timeoutMs) || s.timeoutMs < 1)) {
          errors.push(`config.mcpServers."${name}".timeoutMs must be a positive number`);
        }
      }
    }
  }
  if (o.maxToolOutputChars !== undefined) {
    const n = Number(o.maxToolOutputChars);
    if (!Number.isFinite(n) || n < 2000) {
      errors.push("config.maxToolOutputChars must be a number >= 2000");
    }
  }
  return errors;
}

/** Recursive merge: scalars and arrays are replaced; objects merge key-wise. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(override)) return override as T;
  const out: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    const v = override[key];
    if (v === undefined) continue;
    if (v === null) {
      delete out[key]; // null override deletes the key
      continue;
    }
    out[key] = deepMerge((base as Record<string, unknown>)[key], v);
  }
  return out as T;
}

export function loadJsonFile<T = unknown>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/**
 * Load the live (merged) config. Pass an explicit `path` to load an exact file
 * with no merging (used by tests and VIBECODER_CONFIG handling).
 */
export async function loadConfig(path?: string): Promise<RootConfig> {
  if (path) return loadJsonFile<RootConfig>(path);
  if (process.env.VIBECODER_CONFIG) {
    const file = process.env.VIBECODER_CONFIG;
    const cfg = loadJsonFile<RootConfig>(file);
    const errors = validateConfig(cfg);
    if (errors.length) {
      throw new Error(`config.json has problems in ${file}:\n  ${errors.join("\n  ")}\n  Fix the file above and restart.`);
    }
    return cfg;
  }
  const { builtin, effectiveFile, merged } = configPaths();
  const base = builtin ? loadJsonFile<RootConfig>(builtin) : FALLBACK_CONFIG;
  if (merged) {
    const raw = loadJsonFile<Partial<RootConfig>>(effectiveFile);
    const mergedCfg = deepMerge(base, raw);
    const errors = validateConfig(mergedCfg);
    if (errors.length) {
      const userFile = configPaths().userFile;
      const where = userFile ? ` in ${userFile}` : "";
      throw new Error(
        `config.json has problems that would crash vibecoder:${where}\n  ${errors.join("\n  ")}\n  Fix the file above and restart.`,
      );
    }
    return mergedCfg;
  }
  // Even the unmerged built-in file is validated: a bad shipped config would
  // otherwise only surface as a runtime crash deep inside the provider layer.
  const baseErrors = validateConfig(base);
  if (baseErrors.length) {
    throw new Error(
      `config.json has problems that would crash vibecoder${builtin ? ` in ${builtin}` : ""}:\n  ${baseErrors.join("\n  ")}\n  Fix the file above and restart.`,
    );
  }
  return base;
}

export async function loadConfigInfo(): Promise<{ config: RootConfig; paths: ConfigPaths }> {
  const paths = configPaths();
  const config = await loadConfig();
  return { config, paths };
}

/** Write (or rewrite) the user config file, creating ~/.vibecoder. */
export function writeUserConfig(config: RootConfig): string {
  const file = userConfigFile();
  // userConfigFile() honors VIBECODER_SESSION_DIR, so create the directory that
  // actually holds `file` rather than assuming ~/.vibecoder.
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(config, null, 2) + "\n");
  return file;
}
