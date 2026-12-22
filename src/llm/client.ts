import type { ChatOptions, LLMProvider, ProviderConfig } from "./types";
import type { RoutingConfig } from "./router";
import type { HooksConfig } from "../hooks";
import type { PermissionRule } from "../permissions";
import { AnthropicProvider } from "./providers/anthropic";
import { OpenAICompatibleProvider } from "./providers/openai-compatible";
import { OllamaProvider } from "./providers/ollama";
export { loadConfig, configPaths, userConfigFile } from "../config";
import { loadConfig } from "../config";

export interface DiagnosticsConfig {
  /** Command run after a successful write_file/edit_file (e.g. a typecheck or
   *  lint). Its output is appended to the tool result so the agent sees errors
   *  in the same turn. */
  command: string;
  timeoutMs?: number;
}

export interface QueueConfig {
  /** Absolute or ~-path to the queue JSON. Defaults to ~/.vibecoder/queue.json. */
  file?: string;
  /** Block destructive shell commands during unattended runs. Default false. */
  autoApproveExceptDestructive?: boolean;
  daemonLog?: string;
}

export interface ConnectivityConfig {
  probeUrl?: string;
  pollMs?: number;
  timeoutMs?: number;
}

/** How to spawn one MCP stdio server (declared in config.json). The command
 *  runs with this process's privileges — it is trusted local code. */
export interface McpServerSpec {
  command: string;
  args?: string[];
  /** Extra/override environment for the server process. */
  env?: Record<string, string>;
  /** Per-call timeout in ms (default 30000). */
  timeoutMs?: number;
}

export interface RootConfig {
  provider: string;
  maxSteps?: number;
  maxTurnTimeMs?: number;
  model: string;
  providers: Record<string, ProviderConfig>;
  routing?: RoutingConfig;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  maxInputTokens?: number;
  /** Optional per-minute input-token cap for pacing (e.g. GROQ free-tier ITPM). */
  maxInputTokensPerMinute?: number;
  /** Optional estimated spend guard in USD. Requires known rates and provider
   *  usage; max output is reduced to fit the remaining estimate when possible.
   *  A provider response can still exceed the estimate. */
  maxCostUsd?: number;
    /** Max characters of shell output returned to the model per tool call.
     *  Default 30000. Overlong output is trimmed from the middle, keeping the
     *  head (first errors) and tail (summary). VIBECODER_MAX_OUTPUT overrides
     *  this per-run. */
    maxToolOutputChars?: number;
    /** Max search results (grep/glob) returned per call. Default 50. Both tools
     *  accept an `offset` so a truncated result set can be paged. */
    maxSearchResults?: number;
  /** Plan mode: task turns investigate + produce a plan for human approval before executing. */
  planMode?: boolean;
  /** Local plugin entry files/packages to load at startup (trusted local code;
   *  see src/tools/plugins.ts). Also discoverable via package.json
   *  `vibecoder.extension` or ~/.vibecoder/plugins/. VIBECODER_NO_PLUGINS=1
   *  disables all of it. */
  plugins?: string[];
  /** MCP stdio servers to connect at startup. Their tools are registered
   *  namespaced as `mcp_<server>_<tool>` with `[mcp:<server>]` provenance in
   *  the description. VIBECODER_NO_MCP=1 disables all of it. */
  mcpServers?: Record<string, McpServerSpec>;
  queue?: QueueConfig;
  connectivity?: ConnectivityConfig;
  /** Permission model for tool execution. Controls what the agent is allowed to do. */
  permissions?: {
    /** Controls destructive shell commands (rm -rf, chmod 777, etc.).
     *  "allow" = run freely (default, backward-compatible). "ask" = prompt before running.
     *  "deny" = block entirely. */
    destructive?: "allow" | "ask" | "deny";
    /** Controls built-in network tools and classified outbound shell commands. */
    network?: "allow" | "deny";
    /** Controls filesystem access scope for file tools and bash.
     *  "workspace" = restrict to the current working directory tree.
     *  "full" = allow access to the entire filesystem (default, backward-compatible). */
    filesystem?: "workspace" | "full";
    /** When false (default), API-key-shaped env vars (*_API_KEY, *_TOKEN,
     *  *_SECRET, ...) are withheld from spawned child processes so bash cannot
     *  read them. Set true only when a task needs those vars in a subprocess. */
    exposeSecrets?: boolean;
    /** Remembered allow/deny rules (tool + glob). deny wins; allow only turns an
     *  "ask" into an allow. */
    rules?: PermissionRule[];
  };
  /** Shell hooks run at lifecycle points. Exit 2 blocks beforePrompt/beforeTool. */
  hooks?: HooksConfig;
  /** Post-edit diagnostics command appended to write/edit tool results. */
  diagnostics?: DiagnosticsConfig;
}

export function createProvider(config: RootConfig, providerName?: string): { provider: LLMProvider; model: string; name: string } {
  const name = providerName || config.provider;
  const pc = config.providers[name];
  if (!pc) throw new Error(`Unknown provider "${name}". Available: ${Object.keys(config.providers).join(", ")}`);
  let provider: LLMProvider;
  const isOllama = pc.type === "ollama" || /127\.0\.0\.1:11434|localhost:11434/.test(pc.baseURL ?? "");
  if (isOllama) {
    provider = new OllamaProvider(pc);
  } else if (pc.type === "anthropic") {
    provider = new AnthropicProvider(pc);
  } else {
    provider = new OpenAICompatibleProvider(pc);
  }
  const model = pc.models.includes(config.model) ? config.model : (pc.models[0] ?? config.model);
  return { provider, model, name };
}
