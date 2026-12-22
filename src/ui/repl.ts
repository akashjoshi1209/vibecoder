import { createProvider, loadConfig, type RootConfig } from "../llm/client";
import { ModelRouter, classifyMessage, classifyMessageWhy, modelsForProvider, type RoutingMode } from "../llm/router";
import { createConnectivityPoller, type ConnectivityPoller } from "../llm/connectivity";
import { draftPlanNote, drainQueue, runChildLoop, type QueueRunnerDeps } from "../queue-runner";
import { loadPlugins } from "../tools/plugins";
import { connectConfigMcpServers, closeAllMcpClients, runMcpCli } from "../mcp";
import { enqueueTask, listTasks, setQueueFileOverride, type QueuedTask } from "../queue";
import { ensureOllamaServe } from "../ollama";
import type { Message, ChatOptions, ChatChunk, StreamResult } from "../llm/types";
import { runAgent } from "../agent/loop";
import { PLAN_MODE_PROMPT, isPlanOutput, stripPlanEnvelope } from "../agent/plan-mode";
import "../tools/bash";
import "../tools/files";
import "../tools/search";
import "../tools/net";
import "../tools/task";
import "../tools/repo-install";
import "../tools/termux";
// tools/tailscale.ts was deleted: it also registered "tailscale_status" and was
// shadowing network.ts, which is the better implementation.
import "../tools/network";
import "../tools/env";
import "../tools/git";
import "../tools/connectivity";
import "../tools/todo";
import "../tools/background";
import { formatTodos, getTodos, clearTodos } from "../tools/todo";
import { listTools } from "../tools/registry";
import { clampContextBlock, contextBudgetTokens, loadContextPrompt } from "../project-context";
import { dispatchSlashCommand, slashHelpText } from "../slash";
import { registerBragCommand } from "../brag";
import { registerGraphifyCommands } from "../graphify";
import { configureHooks, runHooks } from "../hooks";
import { expandAtMentions } from "../mentions";
import { createWorktree, listAgentPresets, loadAgentPreset } from "../agents";
import { killAllBackgroundJobs, onBackgroundExit } from "../tools/background";
import { spawnCollect } from "../tools/proc";
import {
  AUTO_DEFAULT_MAX_ITERATIONS,
  AUTO_DEFAULT_MAX_MINUTES,
  AUTO_MAX_ITERATIONS,
  autoStatusText,
  createMarkerFilter,
  parseAutoArgs,
  runAutonomousLoop,
  tokenizeAutoArgs,
  type AutoRunResult,
  type AutoStopStatus,
  type ParsedAutoArgs,
} from "../autonomous";
import { spawn } from "node:child_process";
import { closeSync, createWriteStream, mkdirSync, openSync } from "node:fs";
import { dirname as pathDirname } from "node:path";
import { estimateMessagesTokens, estimateTokens } from "../llm/tokens";
import { summarizeHistory } from "../llm/compact";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { saveSession, saveLast, loadSession, loadLast, listSessions, deleteSession, resolveResumeArg, type SessionData, type PendingTask } from "../session";
import { resolve } from "../tools/fs-utils";
import { hasControllingTty } from "./terminal";
import { TUI } from "./tui";
import { setRuntimeIdentity, buildSelfReport, SELF_EDIT_PROTOCOL, identityPrompt } from "../self-knowledge";
import { appendLedger, restoreSelfFiles, selfFileDiffStat, ledgerSummary } from "../self-edit";
import "../self-knowledge";
import { createInterface } from "node:readline";
import { copyUnlessForeign, normalizeForPrompt, readClipboard, writeClipboard } from "./clipboard";
import { loadDotEnv } from "../env";
import { runDoctor } from "../doctor";
import { runSetup } from "../setup";
import { readPackageJson } from "../paths";
import { resolvePermissions, permissionAudit, onPermissionDecision, filterEnv, escapeGlob, matchPermissionRule, checkDestructiveCommand, checkNetworkCommand, type Permissions } from "../permissions";
import { RunTrace, replayTrace, formatReplaySummary } from "../trace";
import { setRootConfig } from "../runtime";
import { recordCost, costSummary, costReportText, ratesPerMillion } from "../cost";
import {
  describeDiff,
  revertSession,
  sessionDiff,
  setChangeSession,
} from "../changelog";
import {
  createCheckpoint,
  deleteCheckpoint,
  describeCheckpoint,
  diffAgainstCheckpoint,
  getCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
  type Checkpoint,
} from "../checkpoint";
import { fetchWeather, formatWeather, localDateTime, localTimeZone } from "../weather";

const colors = {
  dim: "\x1b[2m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  red: "\x1b[31m",
  gray: "\x1b[90m",
  reset: "\x1b[0m",
  bold: "\x1b[1m",
};

let messages: Message[] = [];
let systemPrompt = "";
let providerStream: (opts: ChatOptions, onChunk: (c: ChatChunk) => void) => Promise<StreamResult>;
let llmModel = "";
let providerName = "";
let cwd = process.cwd();
let activeAbort: AbortController | null = null;
let chatTemperature: number | undefined;
let chatMaxTokens: number | undefined;
let maxSteps = 40;
let maxInputTokens: number | undefined;
let maxInputTokensPerMinute: number | undefined;
let sessionId = "";
let rootConfig: RootConfig | null = null;
let router: ModelRouter | null = null;
let routerMode: RoutingMode = "auto";
let taskActive = false;
let connectivityPoller: ConnectivityPoller | null = null;
let online = false;
/** False until the first connectivity probe resolves (deferred TUI startup). */
let onlineChecked = false;
/** Deferred startup tasks: the TUI paints first and awaits these on demand. */
let onlineReady: Promise<void> | null = null;
let extensionsReady: Promise<void> | null = null;
let ollamaReady: Promise<void> | null = null;
/** Extension report lines collected during deferred startup (shown on the welcome). */
let startupLines: string[] = [];
/** Weather widget: colored text for the header, plain text for the model. */
let weatherLine = "";
let weatherText = "";
let weatherReady: Promise<void> | null = null;
let weatherTimer: ReturnType<typeof setInterval> | null = null;
let nowDraining = false;
let tuiRef: TUI | null = null;
let permissions: Permissions = resolvePermissions({}, process.cwd());
/** Line-mode approval prompt (no TUI). Set by mainLineInteractive; one-shot
 *  --prompt runs stay unattended and fall back to denied. */
let lineConfirm: ((name: string, args: Record<string, unknown>, reason?: string) => Promise<boolean>) | null = null;
/** The directory the agent is scoped to. Set from --cwd before init() runs so
 *  the permission model is resolved against the right root. */
let sessionCwd = process.cwd();
/** Run trace for this process (--trace <file>); null when not recording. */
let trace: RunTrace | null = null;
/** Plan mode is a one-turn gate; the phase applies to the turn that follows a
 *  /plan command or --plan, then clears so the next message can execute the plan. */
let planPhaseNextTurn = false;
/** Set while a task is unfinished, cleared when a turn completes normally.
 *  Persisted with the session so `--resume` can see the task never landed. */
let pendingTask: PendingTask | undefined;
/** Compaction digest carried across turns and into resumed sessions — the
 *  durable half of summarizing compaction (see AgentResult.compactionSummary). */
let compactionDigest: string | undefined;
/** Images staged with /image, attached to the next user message as data URLs. */
let pendingImages: string[] = [];
/** `--output-format json`: one-shot runs print a single JSON object instead of banner/text. */
let jsonOutput = false;
/** Summary of the most recent turn, for --output-format json. */
let lastTurnReport: Record<string, unknown> | null = null;
/** Stable id for auto-checkpoints before a session has been saved/named. */
let checkpointSession = "";

function checkpointSessionId(): string {
  if (sessionId) return sessionId;
  if (!checkpointSession) checkpointSession = `session-${new Date().toISOString().slice(0, 10)}-${Date.now().toString(36)}`;
  return checkpointSession;
}

function limitsFor(cfg: RootConfig): { maxInputTokens?: number; maxInputTokensPerMinute?: number } {
  return {
    maxInputTokens: cfg.maxInputTokens ?? (cfg.provider === "groq" ? 5000 : undefined),
    maxInputTokensPerMinute: cfg.maxInputTokensPerMinute ?? (cfg.provider === "groq" ? 7000 : undefined),
  };
}

function shortId(provider: string, model: string): string {
  return model.startsWith(provider + "/") ? model.slice(provider.length + 1) : model;
}

/** Live environment block appended to each turn's system prompt. */
function environmentPrompt(): string {
  const shell = process.env.SHELL || (process.platform === "win32" ? "bash (Git Bash)" : "sh");
  const tz = localTimeZone();
  const lines = [
    "\n\n## Environment (live)",
    `- cwd: ${cwd}`,
    `- platform: ${process.platform} ${process.arch}`,
    `- local date & time: ${localDateTime(new Date())}${tz ? ` (${tz})` : ""}`,
    `- shell: ${shell}`,
    ...(weatherText ? [`- weather now: ${weatherText}`] : []),
    "- The local time and weather above are live values: answer time/weather questions from them directly instead of saying you cannot check.",
  ];
  return lines.join("\n");
}

/** Project (AGENTS.md / CLAUDE.md) + personal instructions, re-read each turn
 *  so edits take effect on the next message. With `maxTokens`, the block is
 *  clamped so the untrimmable system prompt cannot overflow the route's cap. */
function contextPrompt(maxTokens?: number): string {
  try {
    const block = loadContextPrompt(cwd);
    return maxTokens === undefined ? block : clampContextBlock(block, maxTokens);
  } catch {
    return "";
  }
}

/** Token allowance for the project-instructions block on a route. */
function contextAllowance(maxInput: number | undefined, maxInputPerMinute: number | undefined, withTools: boolean): number | undefined {
  return contextBudgetTokens({
    maxInputTokens: maxInput,
    maxInputTokensPerMinute: maxInputPerMinute,
    baseTokens: estimateTokens(systemPrompt) + estimateTokens(environmentPrompt()) + 100,
    toolsTokens: withTools ? estimateTokens(JSON.stringify(listTools())) : 0,
  });
}

/** Heavy-side allowance for the autonomous loop and the offline task queue. */
function heavyContextAllowance(): number | undefined {
  const r = rootConfig?.routing;
  return contextAllowance(r?.heavyMaxInputTokens, r?.heavyMaxInputTokensPerMinute, true);
}

/** Prompt template from .vibecoder/commands/<name>.md or ~/.vibecoder/commands/
 *  <name>.md; $ARGUMENTS is replaced with the text after the command name. */
function loadCustomCommand(line: string): string | null {
  const body = line.trim().replace(/^\/+/, "");
  const sp = body.search(/\s/);
  const name = sp === -1 ? body : body.slice(0, sp);
  const argv = sp === -1 ? "" : body.slice(sp + 1).trim();
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return null;
  const candidates = [
    join(cwd, ".vibecoder", "commands", `${name}.md`),
    join(homedir(), ".vibecoder", "commands", `${name}.md`),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      return readFileSync(file, "utf8").replace(/\$ARGUMENTS/g, argv).trim();
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/** Compact workspace overview for /init: top-level entries, manifest, README head. */
function buildRepoOverview(dir: string): string {
  const lines: string[] = [];
  const skip = new Set(["node_modules", ".git", "dist", "build", ".next", ".vibecoder"]);
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !skip.has(e.name))
      .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
      .slice(0, 80);
    lines.push(entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n"));
  } catch {
    /* empty overview */
  }
  for (const name of ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"]) {
    const p = join(dir, name);
    if (!existsSync(p)) continue;
    try {
      lines.push(`\n--- ${name} ---\n${readFileSync(p, "utf8").slice(0, 1800)}`);
    } catch {
      /* ignore unreadable manifest */
    }
    break;
  }
  for (const name of ["README.md", "readme.md"]) {
    const p = join(dir, name);
    if (!existsSync(p)) continue;
    try {
      lines.push(`\n--- ${name} (head) ---\n${readFileSync(p, "utf8").slice(0, 1500)}`);
    } catch {
      /* ignore */
    }
    break;
  }
  return lines.join("\n");
}

function routeLabel(): string {
  if (!router) return "";
  const { chat, heavy } = router.names();
  const c = router.chatIdentity();
  const h = router.heavyIdentity();
  const cLabel = `${chat}/${shortId(chat, c.model)}`;
  const hLabel = `${heavy}/${shortId(heavy, h.model)}`;
  // Same provider but different models (chat qwen ↔ heavy gpt-oss on groq) is
  // still two routes; collapsing on provider alone hid the heavy model.
  if (cLabel === hLabel) return `router ${routerMode} · ${cLabel}`;
  return `router ${routerMode} · chat ${cLabel} ↔ heavy ${hLabel}`;
}

function currentSession(): SessionData {
  return {
    id: sessionId || `session-${new Date().toISOString().slice(0, 10)}-${Date.now().toString(36)}`,
    title: sessionTitleFromMessages(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    provider: providerName,
    model: llmModel,
    cwd,
    systemPrompt,
    messages,
    routerMode,
    messageCount: messages.length,
    pending: pendingTask,
    compaction: compactionDigest,
  };
}

function sessionTitleFromMessages(): string {
  const firstUser = messages.find((m) => m.role === "user");
  const base = firstUser?.content?.trim() ?? "(empty conversation)";
  return base.length > 46 ? base.slice(0, 46) + "…" : base;
}

function persistLast(): void {
  try {
    saveLast(currentSession());
  } catch {
    /* saving is best-effort */
  }
}

function applySession(s: SessionData | null): boolean {
  if (!s || !Array.isArray(s.messages)) return false;
  messages = s.messages.filter((m) => m && typeof m.role === "string");
  sessionId = s.id;
  taskActive = false;
  // Carry the unfinished marker across so /resume can say why the transcript
  // stops where it does, instead of leaving the model to guess.
  pendingTask = s.pending;
  // And the compaction digest, so resumed findings are not re-lost.
  compactionDigest = s.compaction;
  setChangeSession(sessionId);
  if (s.routerMode) routerMode = s.routerMode;
  if (s.systemPrompt) systemPrompt = s.systemPrompt;
  if (s.cwd) cwd = s.cwd;
  if (s.provider && rootConfig) {
    try {
      const r = createProvider(rootConfig, s.provider);
      providerName = r.name;
      llmModel = s.model || r.model;
      providerStream = r.provider.streamChat.bind(r.provider);
      router?.setChat(providerName, llmModel);
      router?.setHeavy(providerName, llmModel);
    } catch {
      /* keep current provider */
    }
  }
  return true;
}

function banner(_provider: string, _model: string, _dir: string): string[] {
  return [];
}

/** Load local plugins and connect configured MCP servers — both startup-only
 *  (they register tools; /reload-config deliberately does not re-run them) and
 *  both failure-tolerant: a broken plugin or unreachable server degrades to a
 *  printed line, never a dead startup. --no-plugins / --no-mcp skip them. */
async function loadExtensions(config: RootConfig, wsCwd: string, onLine?: (line: string) => void): Promise<void> {
  const emit = onLine ?? ((line: string) => process.stdout.write(`${line}\n`));
  if (!process.argv.includes("--no-plugins")) {
    const report = await loadPlugins({ cwd: wsCwd, plugins: config.plugins });
    for (const l of report.loaded) {
      emit(`${colors.dim}plugin: ${l.source} → ${l.tools.join(", ") || "(no tools registered)"}${colors.reset}`);
    }
    for (const e of report.errors) {
      emit(`${colors.red}plugin error: ${e.source}: ${e.error}${colors.reset}`);
    }
  }
  if (process.argv.includes("--no-mcp")) return;
  const mcp = await connectConfigMcpServers(config, { cwd: wsCwd });
  for (const l of mcp.loaded) {
    emit(`${colors.dim}mcp: ${l.name} → ${l.tools.join(", ") || "(no tools)"}${colors.reset}`);
  }
  for (const e of mcp.errors) {
    emit(`${colors.red}mcp error: ${e.source}: ${e.error}${colors.reset}`);
  }
  // Servers are children of this process; on a clean exit end their stdin so
  // they exit themselves, and kill the tree as the fallback.
  process.once("exit", closeAllMcpClients);
}

/** Tear down long-lived children (MCP servers, background jobs) once an
 *  unattended run is over. They keep the event loop alive, so without this a
 *  one-shot `--prompt` / `auto` run prints its answer and never exits — which
 *  hangs any caller waiting on the process (Alan's delegate, scripts). The
 *  "exit" hook above cannot help: it only fires after the loop has drained. */
function shutdownRuntime(): void {
  connectivityPoller?.stop();
  closeAllMcpClients();
  killAllBackgroundJobs();
}

async function init(deferSlow = false) {
  registerBragCommand();
  registerGraphifyCommands(() => cwd);
  const config = await loadConfig();
  rootConfig = config;
  if (typeof config.maxSteps === "number" && Number.isFinite(config.maxSteps) && config.maxSteps >= 1) {
    maxSteps = Math.floor(config.maxSteps);
  }
  // Publish the live config so tools can read config-derived tuning (the shell
  // output cap, search result limits) without ToolContext having to carry it.
  setRootConfig(config);
  configureHooks(config.hooks);
  onBackgroundExit((info) => {
    const msg = `[${info.id}] exited (code ${info.exitCode ?? "?"}) after ${(info.elapsedMs / 1000).toFixed(1)}s: ${info.command}`;
    if (tuiRef) tuiRef.printToScrollback(`${colors.dim}${msg}${colors.reset}`);
    else process.stdout.write(`${colors.dim}${msg}${colors.reset}\n`);
  });
  setQueueFileOverride((config as any).queue?.file);
  // Resolve the permission model once and thread it into every tool call.
  // Previously ctx.permissions was never set at runtime, so a config with
  // permissions.filesystem = "workspace" or destructive = "deny" was inert.
  permissions = resolvePermissions(config, sessionCwd);
  const resolved = createProvider(config);
  providerName = resolved.name;
  llmModel = resolved.model;
  systemPrompt = (config.systemPrompt ?? "You are Vibecoder.") + SELF_EDIT_PROTOCOL;
  setRuntimeIdentity(providerName, llmModel);
  chatTemperature = config.temperature;
  chatMaxTokens = config.maxTokens;
  const limits = limitsFor(config);
  maxInputTokens = limits.maxInputTokens;
  maxInputTokensPerMinute = limits.maxInputTokensPerMinute;
  providerStream = resolved.provider.streamChat.bind(resolved.provider);
  router = new ModelRouter(config, limits);
  // The change log and checkpoints are keyed by session id. Set it before any
  // resume so a resumed session keeps appending to its own trail rather than
  // starting a fresh one that would leave the restored session's edits
  // unattributed.
  setChangeSession(sessionId || "startup");

  // ── local ollama autostart ─────────────────────────────────────────────────
  // Interactive TUI: start this in the background so the welcome screen paints
  // at once; an offline turn awaits it before resolving the local model.
  const startOllama = async (): Promise<void> => {
    if (!router?.offlineIdentity()) return;
    const oll = await ensureOllamaServe({
      readyTimeoutMs: 6000,
      onLog: (line) => {
        if (!deferSlow) process.stdout.write(`${colors.dim}${line}${colors.reset}\n`);
      },
    });
    if (oll && !oll.running && !(oll.error ?? "").includes("autostart disabled") && !deferSlow) {
      process.stdout.write(`${colors.dim}note: offline chat needs a local model (ollama pull qwen3.5:9b); meanwhile set GROQ_API_KEY so online routes keep working.${colors.reset}\n`);
    }
  };
  ollamaReady = startOllama();
  if (!deferSlow) await ollamaReady;
  // ──────────────────────────────────────────────────────────────────────────

  // ── connectivity ──────────────────────────────────────────────────────────
  const probeCfg = config.connectivity ?? {};
  const probeUrl = probeCfg.probeUrl ?? "https://api.groq.com/openai/v1/models";
  const pollMs = probeCfg.pollMs ?? 15_000;
  const timeoutMs = probeCfg.timeoutMs ?? 8_000;
  connectivityPoller = createConnectivityPoller(
    { probeUrl, timeoutMs, pollMs },
    (now) => {
      online = now;
      if (tuiRef) {
        const rl = routeLabel();
        tuiRef.setStatus(
          `${onlineStatus()}${planTag()}${rl ? rl + " · " : ""}approve ${tuiRef.approveMode === "on" ? "on" : "off"}${taskActive ? " · task in progress" : ""}${contextPct()} · PgUp/PgDn scroll`,
          8,
        );
      }
      if (online) void inAppDrain();
    },
  );
  onlineReady = connectivityPoller.checkNow().then(() => {
    online = connectivityPoller!.online;
    onlineChecked = true;
    if (tuiRef && !tuiRef.busy) tuiRef.setStatus(idleStatusText(tuiRef), 8);
  });
  if (!deferSlow) await onlineReady;
  // ──────────────────────────────────────────────────────────────────────────

  const pIdx = process.argv.indexOf("--provider");
  if (pIdx !== -1 && process.argv[pIdx + 1]) {
    const r = createProvider(config, process.argv[pIdx + 1]);
    providerName = r.name;
    providerStream = r.provider.streamChat.bind(r.provider);
    const mIdx = process.argv.indexOf("--model");
    if (mIdx !== -1 && process.argv[mIdx + 1]) {
      llmModel = process.argv[mIdx + 1];
      router?.setChat(providerName, llmModel);
      router?.setHeavy(providerName, llmModel);
    } else {
      const models = modelsForProvider(config, providerName, r.model);
      llmModel = models.chat;
      router?.setChat(providerName, models.chat);
      router?.setHeavy(providerName, models.heavy);
    }
  } else {
    // --model without --provider was silently ignored; pin the provider's side
    // to the requested model the same way /model does.
    const mIdx = process.argv.indexOf("--model");
    if (mIdx !== -1 && process.argv[mIdx + 1]) {
      llmModel = process.argv[mIdx + 1];
      router?.setChat(providerName, llmModel);
      router?.setHeavy(providerName, llmModel);
    }
  }
  setRuntimeIdentity(providerName, llmModel);

  const dirArg = process.argv.indexOf("--cwd");
  if (dirArg !== -1 && process.argv[dirArg + 1]) {
    cwd = resolve(process.argv[dirArg + 1], { cwd: process.cwd() });
  }
  // Re-resolve permissions against the final working directory, since --cwd
  // can move the session after the first resolution in init().
  sessionCwd = cwd;
  permissions = resolvePermissions(config, sessionCwd);

  // ── extensions: local plugins + MCP servers ────────────────────────────────
  // Startup-only by design: both paths register tools, and re-running them on
  // /reload-config would collide on names. Restart to pick up new extensions.
  // In the deferred TUI path the lines are collected for the welcome block
  // instead of being printed over the live screen.
  extensionsReady = loadExtensions(
    config,
    sessionCwd,
    deferSlow ? (line) => startupLines.push(line) : undefined,
  )
    .catch((err: any) => {
      startupLines.push(`${colors.red}extensions error: ${err?.message ?? err}${colors.reset}`);
    })
    .then(() => {
      if (tuiRef && !tuiRef.busy) tuiRef.setStatus(idleStatusText(tuiRef), 8);
    });
  if (!deferSlow) await extensionsReady;
  // ──────────────────────────────────────────────────────────────────────────

  const stepsIdx = process.argv.indexOf("--max-steps");
  if (stepsIdx !== -1 && process.argv[stepsIdx + 1]) {
    const n = parseInt(process.argv[stepsIdx + 1], 10);
    if (Number.isFinite(n) && n > 0) maxSteps = n;
  }

  // CLI overrides for the permission model, so a run can be locked down without
  // editing config.json: --no-network, --sandbox, --no-secrets, --deny-destructive
  if (process.argv.includes("--deny-destructive")) permissions.destructive = "deny";
  if (process.argv.includes("--ask-destructive")) permissions.destructive = "ask";
  if (process.argv.includes("--allow-destructive")) permissions.destructive = "allow";
  if (process.argv.includes("--no-network")) permissions.network = "deny";
  if (process.argv.includes("--allow-network")) permissions.network = "allow";
  if (process.argv.includes("--sandbox")) permissions.filesystem = "workspace";
  if (process.argv.includes("--expose-secrets")) permissions.exposeSecrets = true;
  // Search engine choice: --no-grep forces the bounded in-process fallback
  // (also reachable as VIBECODER_NO_GREP=1 for CI/tests).
  if (process.argv.includes("--no-grep")) process.env.VIBECODER_NO_GREP = "1";
  if (process.argv.includes("--plan")) {
    planPhaseNextTurn = true;
  }

  // Structured run trace: --trace <file> appends every provider step, tool
  // call, approval and permission decision; --trace-anon scrubs home/cwd paths
  // and secret-shaped tokens first so the file is safe to attach to a bug
  // report. Permission decisions are made deep inside the tools, so the audit
  // listener is the one seam that surfaces them here without a tracer being
  // threaded through every tool. (--trace-replay is handled in main() — it
  // prints a recorded trace and exits before any of this runs.)
  const traceIdx = process.argv.indexOf("--trace");
  if (traceIdx !== -1 && process.argv[traceIdx + 1]) {
    trace = new RunTrace(process.argv[traceIdx + 1], {
      anon: process.argv.includes("--trace-anon"),
      cwd: sessionCwd,
    });
    onPermissionDecision((d) =>
      trace?.write({
        kind: "permission",
        domain: d.domain,
        rule: d.rule,
        action: d.action,
        reason: d.reason,
        tool: d.tool,
      }),
    );
    trace.write({ kind: "note", text: `trace started · provider=${providerName} model=${llmModel}` });
  }
}

function onlineStatus(): string {
  if (online) return "";
  if (!onlineChecked) return "connecting… · ";
  const off = router?.offlineIdentity();
  return off ? `offline (${off.provider}/${off.model}) · ` : "offline · ";
}

/** The resting status-bar line (also repainted after deferred startup steps). */
function idleStatusText(tui?: TUI): string {
  const rl = routeLabel();
  return `${onlineStatus()}${planTag()}${rl ? rl + " · " : ""}approve ${tui?.approveMode === "on" ? "on" : "off"}${taskActive ? " · task in progress" : ""}${contextPct()} · PgUp/PgDn scroll`;
}

/** Idle welcome block: what this session is, where it runs, how to start. */
let cachedVersion: string | undefined;
function welcomeLines(): string[] {
  // Cached: the welcome is rebuilt on every idle render (each keystroke).
  const version = cachedVersion ?? (cachedVersion = readPackageJson()?.version ?? "");
  const rl = routeLabel();
  const lines = [
    `${colors.bold}${colors.cyan}vibecoder${colors.reset}${version ? `${colors.dim} v${version}${colors.reset}` : ""} ${colors.dim}— local-first coding agent${colors.reset}`,
    "",
    `${colors.dim}workspace${colors.reset}  ${cwd}`,
    `${colors.dim}provider${colors.reset}   ${providerName} · ${llmModel}`,
  ];
  if (rl) lines.push(`${colors.dim}route${colors.reset}      ${rl.replace(/^router /, "")}`);
  if (startupLines.length) lines.push(`${colors.dim}tools${colors.reset}      ${startupLines.join("  ")}`);
  lines.push("");
  lines.push(`${colors.dim}Type a task and press Enter to start.${colors.reset}`);
  lines.push(`${colors.green}/help${colors.reset} ${colors.dim}commands${colors.reset}   ${colors.green}/model${colors.reset} ${colors.dim}switch model${colors.reset}   ${colors.green}/context${colors.reset} ${colors.dim}token budget${colors.reset}   ${colors.green}@file${colors.reset} ${colors.dim}attach${colors.reset}`);
  lines.push(`${colors.dim}Ctrl+C interrupt · PgUp/PgDn scroll · /exit quit${colors.reset}`);
  return lines;
}

/** Chat-screen header: brand on the left, clock + weather widgets on the right. */
function chatHeader(): { left: string; right: string } {
  const now = new Date();
  const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const left = ` ${colors.bold}${colors.cyan}vibecoder${colors.reset}`;
  const right = `${colors.bold}${clock}${colors.reset}${weatherLine ? `  ${colors.gray}·${colors.reset}  ${weatherLine}` : ""} `;
  return { left, right };
}

async function refreshWeather(): Promise<void> {
  const w = await fetchWeather();
  if (!w) return;
  const f = formatWeather(w);
  weatherText = `${w.city ? `${w.city}, ` : ""}${f} (updated ${localDateTime(new Date()).slice(11)})`;
  weatherLine = `${w.city ? `${colors.gray}${w.city}${colors.reset} · ` : ""}${f}`;
  tuiRef?.refresh();
}

/** Fetch the header weather once and refresh it periodically; failures are silent. */
function startWeather(): void {
  if (weatherTimer) return;
  weatherReady = refreshWeather();
  weatherTimer = setInterval(() => { void refreshWeather(); }, 10 * 60_000);
  weatherTimer.unref?.();
}

const RE_WEATHER_ASK = /\b(weather|temperature|forecast|rain(y|ing)?|humid(ity)?|how (hot|cold)|monsoon)\b/i;

/** Make sure the live environment block has weather before a turn that asks about it. */
async function ensureWeatherFor(userInput: string): Promise<void> {
  if (!RE_WEATHER_ASK.test(userInput)) return;
  if (weatherReady) await weatherReady;
  if (!weatherText) await refreshWeather();
}

function planTag(): string {
  return planPhaseNextTurn ? "plan · " : "";
}

/** Approximate share of the input-token budget the conversation is using. */
function contextPct(): string {
  if (!maxInputTokens) return "";
  const used = estimateMessagesTokens(messages) + (compactionDigest ? estimateTokens(compactionDigest) : 0);
  return ` · ctx ${Math.round((used / maxInputTokens) * 100)}%`;
}

/** Queue a task that was given while offline. Draft a plan note with the local
 *  model and print a preview to the TUI/REPL. */
async function queueOfflineTask(userInput: string, tui?: TUI): Promise<void> {
  if (!router || !rootConfig) return;
  const offRoute = router.resolveOffline(userInput);
  let planNote: string | undefined;
  try {
    planNote = await draftPlanNote(offRoute, userInput, 120_000);
  } catch { /* best-effort */ }

  const task = enqueueTask({
    userMessage: userInput,
    cwd,
    sessionId: sessionId || `session-${Date.now().toString(36)}`,
    systemPrompt: systemPrompt + contextPrompt(heavyContextAllowance()) + environmentPrompt(),
    planNote,
  });

  const print = (s: string) => { if (tui) tui.printToScrollback(s); else process.stdout.write(s + "\n"); };
  print(`${colors.green}✓ queued${colors.reset} ${colors.dim}${task.id}${colors.reset} — will run automatically when connectivity returns`);
  if (planNote) print(`${colors.dim}${planNote.slice(0, 600)}${colors.reset}`);
  else print(`${colors.dim}(offline plan draft unavailable — the task is still queued)`);

  persistLast();
}

/** Drain the task queue now, streaming activity to the active TUI. */
async function inAppDrain(): Promise<void> {
  if (nowDraining || !router || !rootConfig) return;
  nowDraining = true;
  try {
    const cfg = rootConfig.queue ?? {};
    const deps: QueueRunnerDeps = {
      config: rootConfig,
      router,
      maxSteps: maxSteps,
      autoApproveExceptDestructive: cfg.autoApproveExceptDestructive ?? false,
      onLog: (line) => tuiRef?.printToScrollback(line),
    };
    const { ran, failed } = await drainQueue(deps);
    if (tuiRef && ran) tuiRef.printToScrollback(`${colors.green}[queue] drained ${ran} task(s)${failed ? `, ${failed} failed` : ""}${colors.reset}`);
  } finally {
    nowDraining = false;
  }
}

function brief(args: Record<string, unknown>): string {
  const s = JSON.stringify(args);
  return s.length > 120 ? s.slice(0, 120) + "…" : s;
}

/** Colored preview of a file edit: removed old lines, added new lines. */
function diffPreview(name: string, args: Record<string, unknown>): string[] | null {
  const MAX = 12;
  const clip = (s: string) => (s.length > 160 ? s.slice(0, 160) + "…" : s);
  const linesOf = (text: string, mark: string, color: string): string[] => {
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    const shown = lines.slice(0, MAX).map((l) => `  ${color}${mark} ${clip(l)}${colors.reset}`);
    if (lines.length > MAX) shown.push(`  ${colors.dim}  … ${lines.length - MAX} more line(s)${colors.reset}`);
    return shown;
  };
  if (name === "edit_file" && typeof args.oldString === "string" && typeof args.newString === "string") {
    return [...linesOf(args.oldString, "-", colors.red), ...linesOf(args.newString, "+", colors.green)];
  }
  if (name === "write_file" && typeof args.content === "string") {
    return linesOf(args.content, "+", colors.green);
  }
  return null;
}

/** `!command`: run a shell command directly, without involving the model.
 *  The hard permission blocks (deny rules, destructive=deny, network=deny)
 *  still apply; destructive=ask prompts like a tool call would. */
async function runShellPassthrough(command: string, print: (s: string) => void, tui?: TUI): Promise<void> {
  if (!command) return;
  const ruleHit = matchPermissionRule(permissions, "bash", command);
  if (ruleHit?.action === "deny") {
    print(`${colors.red}BLOCKED: command denied by permission rule /${ruleHit.rule.match}/${colors.reset}`);
    return;
  }
  const net = checkNetworkCommand(command, permissions);
  if (net) {
    print(`${colors.red}${net}${colors.reset}`);
    return;
  }
  const destr = checkDestructiveCommand(command, permissions);
  if (destr) {
    if (destr.startsWith("BLOCKED")) {
      print(`${colors.red}${destr}${colors.reset}`);
      return;
    }
    const ok = tui
      ? (await tui.askConfirm(`! ${command} — ${destr}`)) !== "no"
      : lineConfirm
        ? await lineConfirm("bash", { command }, destr)
        : false;
    if (!ok) {
      print(`${colors.dim}left it alone${colors.reset}`);
      return;
    }
  }
  print(`${colors.dim}! ${command}${colors.reset}`);
  const res = await spawnCollect({
    cmd: ["bash", "-lc", command],
    cwd,
    env: { ...filterEnv(process.env, permissions), NO_COLOR: "1" },
    timeoutMs: 120_000,
  });
  const body = [res.stdout, res.stderr]
    .filter((s) => s.trim())
    .join("\n")
    .replace(/\n+$/, "");
  if (body) {
    for (const l of body.split("\n").slice(0, 400)) print(l);
    if (body.split("\n").length > 400) print(`${colors.dim}… output truncated${colors.reset}`);
  }
  if (res.timedOut) print(`${colors.red}[timed out after 120s]${colors.reset}`);
  else if (res.exitCode !== 0) print(`${colors.red}[exit ${res.exitCode}]${colors.reset}`);
}

/** Put the workspace back to a checkpoint: drift report, confirmation gate,
 *  then restore. Shared by /restore and /rewind. */
async function restoreToCheckpoint(cp: Checkpoint, forced: boolean, print: (s: string) => void, tui?: TUI): Promise<void> {
  // Report drift before touching anything. Restoring over unsaved work is
  // exactly the situation where the user needs to see what they are about to
  // lose, and "nothing changed" vs "9 files drifted" is the whole difference.
  const drift = diffAgainstCheckpoint(cp);
  print(`${colors.bold}restore point #${cp.id}${colors.reset}${cp.label ? ` ${colors.dim}${cp.label}${colors.reset}` : ""} ${colors.dim}${cp.ts}${colors.reset}`);
  if (drift.clean) {
    print(`  ${colors.dim}workspace already matches this checkpoint — nothing to restore${colors.reset}`);
    return;
  }
  if (drift.drifted.length) {
    print(`  ${colors.yellow}${drift.drifted.length} file(s) changed since this checkpoint — restoring discards those edits:${colors.reset}`);
    for (const f of drift.drifted.slice(0, 15)) print(`      ${f.slice(cp.cwd.length + 1)}`);
    if (drift.drifted.length > 15) print(`      ${colors.dim}… and ${drift.drifted.length - 15} more${colors.reset}`);
  }
  if (drift.added.length) print(`  ${drift.added.length} file(s) created since — they will remain`);
  if (drift.removed.length) print(`  ${drift.removed.length} file(s) deleted since — restoring recreates them`);

  // Confirmation gate: with a TUI ask; without one (pipe, script, CI) there is
  // nobody to answer, so require an explicit `yes` in the command itself.
  if (tui === undefined && !forced) {
    print(`${colors.red}refusing to restore without confirmation${colors.reset} ${colors.dim}— stdin is not a terminal, so there is nobody to ask${colors.reset}`);
    print(`  ${colors.dim}run ${colors.reset}/restore ${cp.id} yes${colors.dim} to go ahead, after reading the file list above${colors.reset}`);
    return;
  }
  const proceed = tui !== undefined ? await tui.askConfirm(`restore the tree to #${cp.id}? this overwrites the changes above`) : true;
  if (!proceed) {
    print(`${colors.dim}left the workspace alone${colors.reset}`);
    return;
  }
  const res = await restoreCheckpoint(cp);
  if (res.ok) {
    for (const f of res.restored.slice(0, 20)) print(`${colors.green}restored${colors.reset} ${f.slice(cp.cwd.length + 1)}`);
    if (res.restored.length > 20) print(`${colors.dim}  … and ${res.restored.length - 20} more${colors.reset}`);
    if (res.unrecoverable.length) {
      print(`${colors.yellow}not restorable${colors.reset} ${res.unrecoverable.length} file(s) — too large or unreadable when the checkpoint was taken:`);
      for (const f of res.unrecoverable.slice(0, 10)) print(`      ${f.slice(cp.cwd.length + 1)}`);
    }
    print(`${colors.dim}restored ${res.restored.length} file(s) to #${cp.id}. HEAD, the index and unrelated files were not touched.${colors.reset}`);
  } else {
    print(`${colors.red}restore failed${colors.reset} ${colors.dim}${res.error}${colors.reset}`);
    print(`  ${colors.dim}${res.hint}${colors.reset}`);
  }
}

async function handleCommand(line: string, tui?: TUI): Promise<boolean> {
  const print = (s: string) => {
    if (tui) tui.printToScrollback(s);
    else console.log(s);
  };
  const setStatus = () => {
    if (tui) {
      const rl = routeLabel();
      tui.setStatus(`${onlineStatus()}${planTag()}${rl ? `provider ${providerName} · model ${llmModel} · ${rl}` : `provider ${providerName} · model ${llmModel}`}${contextPct()}`, 8);
    }
  };

  if (line.startsWith("!") && line.trim().length > 1) {
    await runShellPassthrough(line.slice(1).trim(), print, tui);
    if (tui) setStatus();
    return true;
  }

  if (["exit", "quit", "/exit", "/quit"].includes(line.trim())) {
    if (tui) tui.close();
    process.exit(0);
    return true;
  }
  if (line.trim() === "/help" || line.trim() === "help") {
    print(`\n${colors.bold}Commands${colors.reset}`);
    print(`  ${colors.green}/provider <name>${colors.reset}  switch provider (groq, ollama, openai, anthropic…)`);
    print(`  ${colors.green}/model <id>${colors.reset}       switch model`);
    print(`  ${colors.green}/route [auto|chat|heavy]${colors.reset} ${colors.dim}model routing: auto-classify, or force chat/heavy model${colors.reset}`);
    print(`  ${colors.green}/approve [on|off]${colors.reset} ${colors.dim}toggle tool approval prompts (default off = no limits)${colors.reset}`);
  print(`  ${colors.green}/plan [on|off]${colors.reset}     ${colors.dim}next turn plans only, then clears — no writes, installs, or git changes${colors.reset}`);
  print(`  ${colors.green}/permissions${colors.reset}         ${colors.dim}show the active permission model${colors.reset}`);
    print(`  ${colors.green}/diff${colors.reset}             ${colors.dim}files this session changed, plus its restore points${colors.reset}`);
    print(`  ${colors.green}/revert [path…|all]${colors.reset}  ${colors.dim}undo those changes from pre-images${colors.reset}`);
    print(`  ${colors.green}/checkpoint [label]${colors.reset}  ${colors.dim}take a restore point · list · drop <id>${colors.reset}`);
    print(`  ${colors.green}/restore <id>${colors.reset}     ${colors.dim}put the workspace back to a restore point${colors.reset}`);
    print(`  ${colors.green}/rewind [n|#id]${colors.reset}    ${colors.dim}back to the restore point auto-taken before the n-th latest turn (default 1)${colors.reset}`);
    print(`  ${colors.green}/image <path…>${colors.reset}    ${colors.dim}attach image file(s) to your next message (vision models)${colors.reset}`);
    print(`  ${colors.green}/save [name]${colors.reset}      save this conversation`);
    print(`  ${colors.green}/resume [name]${colors.reset}    resume a saved conversation (or the last one)`);
    print(`  ${colors.green}/list${colors.reset}             list saved conversations`);
    print(`  ${colors.green}/delete <name>${colors.reset}    delete a saved conversation`);
    print(`  ${colors.green}/about${colors.reset}             self-knowledge report (model, config, tools)`);
    print(`  ${colors.green}/reload-config${colors.reset}     approve staged config edits — make them live`);
    print(`  ${colors.green}/review-self-edits${colors.reset} show audit ledger + pending config diff`);
    print(`  ${colors.green}/undo-self-edits${colors.reset}   reset config.json to last approved state (git)`);
    print(`  ${colors.green}/new${colors.reset}              start a fresh conversation (keeps provider/model)`);
    print(`  ${colors.green}/clear${colors.reset}            clear conversation + screen`);
    print(`  ${colors.green}/queue${colors.reset}            list queued offline tasks (auto-run when online)`);
    print(`  ${colors.green}/run-now${colors.reset}          drain the task queue now`);
    print(`  ${colors.green}/task <p> ;; <p>${colors.reset} ${colors.dim}run prompts as isolated child loops in parallel (see /task)${colors.reset}`);
    print(`  ${colors.green}/auto [--done-when <cmd>] <goal>${colors.reset} ${colors.dim}run unattended until the goal is done/verified or a budget runs out (/auto --help)${colors.reset}`);
    print(`  ${colors.green}/context${colors.reset}           ${colors.dim}token usage of system prompt, tools, messages and digest${colors.reset}`);
    print(`  ${colors.green}/compact${colors.reset}           ${colors.dim}fold older history into a summary digest now${colors.reset}`);
    print(`  ${colors.green}/cost${colors.reset}              ${colors.dim}token + estimated cost breakdown for this session${colors.reset}`);
    print(`  ${colors.green}/todos${colors.reset}             ${colors.dim}show the agent's task checklist${colors.reset}`);
    print(`  ${colors.green}/export [file]${colors.reset}     ${colors.dim}write this conversation to a markdown file${colors.reset}`);
    print(`  ${colors.green}/init [--force]${colors.reset}    ${colors.dim}draft AGENTS.md for this project (loaded into the prompt)${colors.reset}`);
    print(`  ${colors.green}/copy${colors.reset}             ${colors.dim}copy the reply to the clipboard (replaces what's there)${colors.reset}`);
    print(`  ${colors.green}/help${colors.reset}             this help`);
    const extra = slashHelpText();
    if (extra) {
      print(`\n${colors.bold}Registered commands${colors.reset}`);
      print(extra);
    }
    print(`  ${colors.dim}custom: .vibecoder/commands/<name>.md (use $ARGUMENTS) → /<name> [args]${colors.reset}`);
    print(`  ${colors.dim}!<command>${colors.reset}          run a shell command directly (no model involved)`);
    print(`  ${colors.dim}@path${colors.reset}              inline a file or directory (Tab completes paths) · images: /image <path>`);
    print(`  ${colors.dim}Shift+Enter / trailing \\${colors.reset}  new line in the prompt · pasting multi-line text keeps its line breaks`);
    print(`  ${colors.dim}PageUp/PageDown${colors.reset}       scroll back through the conversation`);
    print(
      `  ${colors.green}ctrl-c${colors.reset}            ${
        tui ? "interrupt running task · clear input · exit" : "interrupt a run · copy the line/reply · press twice to exit"
      }\n`,
    );
    return true;
  }
  if (line.trim() === "/copy") {
    const reply = lastAssistantText();
    if (!reply) {
      print(`${colors.dim}nothing to copy yet${colors.reset}`);
      return true;
    }
    print(`${colors.dim}copying the reply (${reply.length} chars)…${colors.reset}`);
    const ok = await writeClipboard(reply);
    print(
      ok
        ? `${colors.green}copied the reply${colors.reset} ${colors.dim}(${reply.length} chars — replaces whatever was on the clipboard)${colors.reset}`
        : `${colors.red}copy failed — clipboard unavailable${colors.reset}`,
    );
    return true;
  }
  if (line.startsWith("/save")) {
    const arg = line.slice(5).trim().replace(/^\/+/, "");
    try {
      const s = currentSession();
      if (arg) s.id = arg;
      sessionId = s.id;
      const f = saveSession(s);
      persistLast();
      print(`${colors.green}saved${colors.reset} ${colors.dim}${f}${colors.reset}`);
    } catch (err: any) {
      print(`${colors.red}save failed: ${err?.message ?? String(err)}${colors.reset}`);
    }
    return true;
  }
  if (line.startsWith("/resume")) {
    const arg = line.slice(7).trim();
    let resumed: SessionData | null = null;
    if (arg) {
      resumed = loadSession(arg);
    } else {
      resumed = loadLast();
    }
    if (!resumed) {
      print(`${colors.red}no previous conversation${arg ? ` named "${arg}"` : ""} found — use /save to keep one, or /list to browse${colors.reset}`);
    } else if (!applySession(resumed)) {
      print(`${colors.red}could not load the saved conversation${colors.reset}`);
    } else {
      setStatus();
      print(`${colors.green}resumed "${resumed.id}"${colors.reset} ${colors.dim}· ${resumed.messages.length} messages · ${resumed.provider}/${resumed.model}${colors.reset}`);
      print(`  ${colors.dim}${resumed.title}${colors.reset}`);
      // Say plainly that the last task never finished. Without this the model
      // resumes into a transcript that simply stops mid-thought and has to infer
      // from prose which edits landed — the failure mode this exists to remove.
      if (resumed.pending) printUnfinishedNote(resumed.pending, print);
    }
    return true;
  }
  if (line.trim() === "/list") {
    const sessions = listSessions();
    if (!sessions.length) {
      print(`${colors.dim}no saved conversations yet — use /save${colors.reset}`);
      return true;
    }
    print(`\n${colors.bold}Saved conversations${colors.reset}`);
    for (const s of sessions) {
      const when = new Date(s.updatedAt).toLocaleString();
      const tag = s.id === sessionId ? colors.green + "•" + colors.reset + " " : "  ";
      print(`  ${tag}${colors.green}${s.id}${colors.reset} ${colors.dim}${s.messageCount} msgs · ${s.provider}/${s.model} · ${when}${colors.reset}`);
      print(`      ${colors.dim}${s.title}${colors.reset}`);
    }
    return true;
  }
  if (line.startsWith("/delete")) {
    const arg = line.slice(7).trim();
    if (!arg) {
      print(`${colors.red}usage: /delete <name>${colors.reset}`);
      return true;
    }
    if (!deleteSession(arg)) print(`${colors.red}no saved conversation named "${arg}"${colors.reset}`);
    else print(`${colors.green}deleted ${arg}${colors.reset}`);
    return true;
  }
  if (line.trim() === "/new") {
    messages = [];
    sessionId = "";
    taskActive = false;
    pendingTask = undefined;
    // A new conversation has no history to summarize — carrying the old
    // digest would inject findings about a task that no longer exists.
    compactionDigest = undefined;
    clearTodos();
    // A fresh conversation gets a fresh trail: /diff and /revert are scoped to
    // the current session, and silently mixing the old session's writes into the
    // new one would make /revert undo files the user never saw changed.
    setChangeSession("");
    const config = await loadConfig();
    if (config.systemPrompt) systemPrompt = config.systemPrompt + SELF_EDIT_PROTOCOL;
    tui?.clearScrollback();
    if (tui) {
      // presentation-only: wordmark is owned by tui.ts centered idle choke; banner() stays, but must NOT be re-emitted to scrollback (accumulates per refresh/keyboard cycle)
      const rl = routeLabel();
      tui.setStatus(`${onlineStatus()}${rl ? `provider ${providerName} · model ${llmModel} · ${rl}` : `provider ${providerName} · model ${llmModel}`}`, 8);
    }
    print(`${colors.dim}fresh conversation started${colors.reset}`);
    return true;
  }
  if (line.startsWith("/model ")) {
    llmModel = line.slice(7).trim();
    if (!llmModel) return true;
    // In a pinned route mode only that side changes; in auto the explicit
    // choice applies to both. Blindly setting both while /route heavy is active
    // was how a chat-sized model ended up serving heavy coding turns.
    const scope = routerMode === "chat" ? "chat" : routerMode === "heavy" ? "heavy" : "both";
    if (scope !== "heavy") router?.setChat(providerName, llmModel);
    if (scope !== "chat") router?.setHeavy(providerName, llmModel);
    taskActive = false;
    setRuntimeIdentity(providerName, llmModel);
    setStatus();
    print(`${colors.dim}model set to ${llmModel}${scope === "both" ? "" : ` (${scope} route)`}${colors.reset}`);
    return true;
  }
  if (line.startsWith("/provider ")) {
    const config = await loadConfig();
    const r = createProvider(config, line.slice(10).trim());
    providerName = r.name;
    providerStream = r.provider.streamChat.bind(r.provider);
    // Same rule as --provider: a side already configured on this provider
    // keeps its own model, so switching provider does not collapse the heavy
    // route (gpt-oss-120b) onto the chat model (qwen3.8-27b).
    const models = modelsForProvider(config, providerName, r.model);
    llmModel = models.chat;
    router?.setChat(providerName, models.chat);
    router?.setHeavy(providerName, models.heavy);
    taskActive = false;
    setRuntimeIdentity(providerName, llmModel);
    setStatus();
    print(
      `${colors.dim}provider set to ${providerName} · chat ${models.chat}` +
        (models.heavy !== models.chat ? ` · heavy ${models.heavy}` : "") +
        `${colors.reset}`,
    );
    return true;
  }
  if (line.startsWith("/route")) {
    const arg = line.slice(6).trim().toLowerCase();
    if (!arg) {
      print(`${colors.dim}mode: ${routerMode} · ${routeLabel() || `provider ${providerName}/${llmModel}`}${colors.reset}`);
      return true;
    }
    if (arg === "auto" || arg === "chat" || arg === "heavy") {
      routerMode = arg;
      taskActive = false;
      setStatus();
      print(`${colors.dim}router mode: ${routerMode}  (chat = ${routeLabel()})${colors.reset}`);
    } else {
      print(`${colors.red}usage: /route [auto|chat|heavy]${colors.reset}`);
    }
    return true;
  }
  if (line === "/plan" || line.startsWith("/plan ")) {
    const arg = line.slice(5).trim().toLowerCase();
    // The gate runPrompt() reads is planPhaseNextTurn; the old `planPhase` var
    // was written here and read nowhere, so /plan silently did nothing.
    if (arg === "on") planPhaseNextTurn = true;
    else if (arg === "off") planPhaseNextTurn = false;
    else if (!arg) planPhaseNextTurn = !planPhaseNextTurn;
    else {
      print(`${colors.red}usage: /plan [on|off]${colors.reset}`);
      return true;
    }
    setStatus();
    print(
      planPhaseNextTurn
        ? `${colors.green}plan mode on${colors.reset} ${colors.dim}— read-only: the next message investigates and returns a plan; write_file, edit_file, and mutating bash/git are blocked${colors.reset}`
        : `${colors.dim}plan mode off — the agent may execute changes again${colors.reset}`,
    );
    return true;
  }
  if (line.startsWith("/approve")) {
    const arg = line.slice(8).trim().toLowerCase();
    if (tui) {
      if (arg === "on") tui.approveMode = "on";
      else if (arg === "off") tui.approveMode = "off";
      else tui.approveMode = tui.approveMode === "on" ? "off" : "on";
      setStatus();
      print(`${colors.dim}tool approval: ${tui.approveMode === "on" ? "on (you approve each tool call)" : "off (agents act freely)"}${colors.reset}`);
    }
    return true;
  }
  if (line.startsWith("/permissions")) {
    const p = permissions;
    print(`${colors.bold}permissions${colors.reset}  (workspace root: ${p.workspaceRoot})`);
    print(`  destructive : ${p.destructive}${p.destructive === "ask" ? ` ${colors.dim}(you are prompted for each guarded command)${colors.reset}` : ""}`);
    print(`  network     : ${p.network}`);
    print(`  filesystem  : ${p.filesystem}`);
    print(`  secrets     : ${p.exposeSecrets ? "exposed to child processes" : "withheld from child processes"}`);
    if (p.rules.length) {
      print(`  rules       : ${p.rules.length} config rule(s)`);
      for (const r of p.rules) {
        const mark = r.action === "allow" ? colors.green : colors.red;
        print(`    ${mark}${r.action.padEnd(5)}${colors.reset} ${r.tool ?? "*"} ${colors.dim}${r.match}${colors.reset}`);
      }
    } else {
      print(`  rules       : none ${colors.dim}("all" at an approval prompt remembers a rule; or set permissions.rules in config.json)${colors.reset}`);
    }
    print(`${colors.dim}  set in config.json under "permissions", or per-run: --sandbox --deny-destructive --no-network${colors.reset}`);
    // The audit ring: every check runs through decide(), so a refusal (or an
    // allow) can always be traced to a domain and the rule that decided it.
    const log = permissionAudit();
    if (log.length) {
      print(`\n  ${colors.bold}recent decisions${colors.reset} ${colors.dim}(oldest first, last ${Math.min(log.length, 8)} of ${log.length})${colors.reset}`);
      for (const d of log.slice(-8)) {
        const mark = d.action === "allow" ? colors.green : d.action === "ask" ? colors.yellow : colors.red;
        print(
          `    ${mark}${d.action.padEnd(5)}${colors.reset} ${d.domain} · ${d.rule}` +
            `${d.reason ? ` ${colors.dim}— ${d.reason}${colors.reset}` : ""}` +
            `${d.tool ? ` ${colors.dim}(${d.tool})${colors.reset}` : ""}`,
        );
      }
    } else {
      print(`\n  ${colors.dim}no permission decisions recorded yet this run${colors.reset}`);
    }
    return true;
  }

  // ── change log: what did this run actually touch, and how do I undo it ──────
  if (line.startsWith("/diff")) {
    const id = sessionId || currentSession().id;
    const diff = sessionDiff(id);
    const cps = listCheckpoints(id);
    print(`${colors.bold}changes in this session${colors.reset} ${colors.dim}(${id})${colors.reset}`);
    print(`  ${describeDiff(diff)}`);
    if (cps.length) {
      print(`\n  ${colors.dim}restore points: ${cps.map((c) => "#" + c.id).join(" ")} — /restore <id>${colors.reset}`);
    }
    print(`${colors.dim}  /revert [path…] undoes these; /revert all undoes everything. Untracked by git, so this works with no commits.${colors.reset}`);
    return true;
  }

  if (line.startsWith("/revert")) {
    const arg = line.slice(7).trim();
    const id = sessionId || currentSession().id;
    const all = !arg || arg === "all";
    const paths = all ? [] : arg.split(/\s+/);
    const res = revertSession(id, paths);
    if (!res.ok) {
      print(`${colors.red}${res.error}${colors.reset}`);
      return true;
    }
    for (const r of res.restored) print(`${colors.green}restored${colors.reset} ${r}`);
    for (const d of res.deleted) print(`${colors.green}deleted${colors.reset} ${d} ${colors.dim}(it did not exist before)${colors.reset}`);
    for (const s of res.skipped) print(`${colors.yellow}skipped${colors.reset} ${s}`);
    print(
      res.restored.length || res.deleted.length
        ? `${colors.dim}reverted ${res.restored.length} modified and ${res.deleted.length} created file(s)${colors.reset}`
        : `${colors.yellow}nothing was reverted${colors.reset}`,
    );
    if (res.skipped.length) print(`${colors.dim}  the change log still lists these — /diff shows what remains${colors.reset}`);
    return true;
  }

  if (line.startsWith("/checkpoint")) {
    const arg = line.slice(11).trim();
    if (arg === "list") {
      const cps = listCheckpoints(sessionId || undefined);
      if (!cps.length) {
        print(`${colors.dim}no restore points yet — /checkpoint [label] takes one${colors.reset}`);
        return true;
      }
      print(`${colors.bold}restore points${colors.reset}`);
      for (const c of cps) print(describeCheckpoint(c));
      print(`${colors.dim}  /restore <id> applies one back · /checkpoint drop <id> forgets it${colors.reset}`);
      return true;
    }
    if (arg.startsWith("drop ")) {
      const target = arg.slice(5).trim();
      const cp = getCheckpoint(target, sessionId || undefined);
      if (!cp) {
        print(`${colors.red}no restore point #${target}${colors.reset}`);
        return true;
      }
      deleteCheckpoint(cp.id, sessionId || undefined);
      print(`${colors.green}forgot restore point #${cp.id}${colors.reset}${cp.gitSha ? ` ${colors.dim}(git object ${cp.gitSha.slice(0, 10)} left for gc)${colors.reset}` : ""}`);
      return true;
    }
    const cp = await createCheckpoint({ sessionId: sessionId || currentSession().id, cwd, label: arg });
    print(`${colors.green}✓ checkpoint #${cp.id}${colors.reset}${cp.label ? ` ${colors.dim}${cp.label}${colors.reset}` : ""}`);
    print(`  ${cp.files.length} dirty file${cp.files.length === 1 ? "" : "s"} recorded`);
    if (cp.gitSha) {
      print(`  ${colors.dim}git object ${cp.gitSha.slice(0, 10)} — /restore #${cp.id} puts the whole tree back, including shell-made changes${colors.reset}`);
    } else {
      print(`  ${colors.dim}not a git repo, or the tree was clean — /revert still covers everything the agent wrote${colors.reset}`);
    }
    if (pendingTask) pendingTask.checkpointId = cp.id;
    return true;
  }

  if (line.startsWith("/restore")) {
    // Strip the confirmation word before parsing the id, so `/restore 2 yes`
    // and `/restore 2` resolve the same checkpoint.
    const rawArg = line.slice(8).trim();
    const arg = rawArg.replace(/\byes\b/gi, "").trim() || rawArg.split(/\s+/)[0];
    if (!arg) {
      print(`${colors.red}usage: /restore <checkpoint-id>${colors.reset} ${colors.dim}— /checkpoint list to see them${colors.reset}`);
      return true;
    }
    const cp = getCheckpoint(arg, sessionId || undefined);
    if (!cp) {
      print(`${colors.red}no restore point #${arg}${colors.reset}`);
      return true;
    }
    // Tested against rawArg, not arg: arg has already had the word stripped out
    // so the id can be parsed, which would leave nothing to match.
    await restoreToCheckpoint(cp, /\byes\b/i.test(rawArg), print, tui);
    return true;
  }

  if (line.startsWith("/rewind")) {
    const rawArg = line.slice(7).trim();
    const sid = sessionId || checkpointSession;
    const autos = sid ? listCheckpoints(sid).filter((c) => c.label.startsWith("auto:")) : [];
    if (!autos.length) {
      print(`${colors.dim}no automatic restore points yet for this session — one is taken before every turn${colors.reset}`);
      return true;
    }
    if (rawArg === "list") {
      print(`${colors.bold}automatic restore points${colors.reset} ${colors.dim}(newest first)${colors.reset}`);
      for (const c of [...autos].reverse()) print(describeCheckpoint(c));
      print(`${colors.dim}  /rewind [n|#id] puts the workspace back · n=1 is the latest${colors.reset}`);
      return true;
    }
    let cp: Checkpoint | null = null;
    if (!rawArg) {
      cp = autos[autos.length - 1];
    } else {
      const n = /^#?(\d+)$/.exec(rawArg);
      if (n) {
        const idx = autos.length - parseInt(n[1], 10);
        cp = idx >= 0 && idx < autos.length ? autos[idx] : null;
        if (!cp) {
          print(`${colors.red}no auto restore point #${n[1]} — ${autos.length} available (/rewind list)${colors.reset}`);
          return true;
        }
      } else {
        cp = getCheckpoint(rawArg.replace(/^#/, ""), sid || undefined);
        if (!cp) {
          print(`${colors.red}no restore point ${rawArg}${colors.reset}`);
          return true;
        }
      }
    }
    await restoreToCheckpoint(cp, false, print, tui);
    return true;
  }

  if (line.startsWith("/image")) {
    const arg = line.slice(6).trim();
    if (!arg) {
      print(`  ${colors.dim}usage: /image <path> [more paths…] — stage image(s) for your next message (staged: ${pendingImages.length})${colors.reset}`);
      return true;
    }
    const MIME: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      gif: "image/gif",
      bmp: "image/bmp",
    };
    const MAX_IMG = 5 * 1024 * 1024;
    for (const p of arg.split(/\s+/).filter(Boolean)) {
      const abs = p.startsWith("~/") || p.startsWith("~\\") ? join(homedir(), p.slice(2)) : pathResolve(cwd, p);
      const ext = abs.toLowerCase().split(".").pop() ?? "";
      const mime = MIME[ext];
      if (!mime) {
        print(`${colors.red}not an image (expected png/jpg/webp/gif/bmp):${colors.reset} ${p}`);
        continue;
      }
      try {
        const size = statSync(abs).size;
        if (size > MAX_IMG) {
          print(`${colors.red}image too large (${(size / 1024 / 1024).toFixed(1)} MB, max 5 MB):${colors.reset} ${p}`);
          continue;
        }
        pendingImages.push(`data:${mime};base64,${readFileSync(abs).toString("base64")}`);
        print(`${colors.green}staged${colors.reset} ${abs} ${colors.dim}— attached to your next message${colors.reset}`);
      } catch (err: any) {
        print(`${colors.red}cannot read image:${colors.reset} ${p} ${colors.dim}${err?.message ?? err}${colors.reset}`);
      }
    }
    return true;
  }
  if (line.trim() === "/about") {
    print(await buildSelfReport());
    const cs = costSummary();
    print(
      cs.turnCount
        ? `\n  ${colors.bold}cost this session${colors.reset}\n${costReportText()}`
        : `\n  ${colors.dim}cost this session: no usage reported by the provider yet${colors.reset}`,
    );
    const staged = selfFileDiffStat();
    print(
      staged
        ? `\n  pending config diff (not yet live):\n${staged}`
        : `\n  ${colors.dim}pending config diff: none${colors.reset}`,
    );
    if (staged) print(`  ${colors.dim}→ run /reload-config to approve and make live, or /undo-self-edits to revert${colors.reset}`);
    return true;
  }
  if (line.startsWith("/reload-config")) {
    const cfg = await loadConfig().catch(() => null);
    if (!cfg) {
      print(`${colors.red}config.json is not valid JSON right now — fix it first.${colors.reset}`);
      return true;
    }
    systemPrompt = (cfg.systemPrompt ?? "You are Vibecoder.") + SELF_EDIT_PROTOCOL;
    chatTemperature = cfg.temperature;
    chatMaxTokens = cfg.maxTokens;
    const limits = limitsFor(cfg);
    maxInputTokens = limits.maxInputTokens;
    maxInputTokensPerMinute = limits.maxInputTokensPerMinute;
    rootConfig = cfg;
    setRootConfig(cfg);
    configureHooks(cfg.hooks);
    // Permission edits are the main reason to reload; without this the new
    // destructive/network/filesystem values were displayed but never enforced.
    permissions = resolvePermissions(cfg, sessionCwd);
    if (!process.argv.includes("--max-steps")) {
      maxSteps = typeof cfg.maxSteps === "number" && Number.isFinite(cfg.maxSteps) && cfg.maxSteps >= 1 ? Math.floor(cfg.maxSteps) : 40;
    }
    router = new ModelRouter(cfg, limits);
    appendLedger({ tool: "/reload-config", file: "config.json", beforeSha: "", afterSha: "", note: "staged config edits approved and applied by human" });
    setStatus();
    print(`${colors.green}approved & applied${colors.reset} — config is now live (${cfg.model ?? "model from config"}).${colors.dim} Consider ${colors.reset}${colors.green}git add config.json && git commit${colors.reset}${colors.dim} to mark this as the new approved baseline.${colors.reset}`);
    return true;
  }
  if (line.startsWith("/undo-self-edits")) {
    const res = restoreSelfFiles();
    if (res.ok) {
      appendLedger({ tool: "/undo-self-edits", file: "config.json", beforeSha: "", afterSha: "", note: "config.json reset to last approved (git HEAD) state by human" });
      const cfg = await loadConfig().catch(() => null);
      if (cfg) {
        systemPrompt = (cfg.systemPrompt ?? "You are Vibecoder.") + SELF_EDIT_PROTOCOL;
        chatTemperature = cfg.temperature;
        chatMaxTokens = cfg.maxTokens;
        const limits = limitsFor(cfg);
        maxInputTokens = limits.maxInputTokens;
        maxInputTokensPerMinute = limits.maxInputTokensPerMinute;
        rootConfig = cfg;
        setRootConfig(cfg);
        configureHooks(cfg.hooks);
        permissions = resolvePermissions(cfg, sessionCwd);
        if (!process.argv.includes("--max-steps")) {
          maxSteps = typeof cfg.maxSteps === "number" && Number.isFinite(cfg.maxSteps) && cfg.maxSteps >= 1 ? Math.floor(cfg.maxSteps) : 40;
        }
        router = new ModelRouter(cfg, limits);
        setStatus();
      }
      print(`${colors.green}config.json reset to the last approved state.${colors.reset}${res.out ? ` (${res.out})` : ""}`);
      print(`  ${colors.dim}restored values are live now.${colors.reset}`);
    } else {
      print(`${colors.red}reset failed:${colors.reset} ${res.out || "git restore errored"}`);
    }
    return true;
  }
  if (line.trim() === "/review-self-edits") {
    print(`\n${colors.bold}Self-edit audit ledger${colors.reset}${ledgerSummary(10).length ? "" : ` ${colors.dim}(empty)${colors.reset}`}`);
    for (const l of ledgerSummary(10)) print(l);
    const staged = selfFileDiffStat();
    print(`\n${colors.bold}Pending config changes (staged, not live)${colors.reset}:${staged ? "\n" + staged : ` ${colors.dim}none${colors.reset}`}`);
    if (staged) print(`  ${colors.dim}/reload-config to approve · /undo-self-edits to revert${colors.reset}`);
    return true;
  }
  if (line.trim() === "/clear") {
    messages = [];
    taskActive = false;
    compactionDigest = undefined;
    clearTodos();
    tui?.clearScrollback();
    if (tui) {
      // presentation-only: wordmark is owned by tui.ts centered idle choke; banner() stays, but must NOT be re-emitted to scrollback (accumulates per refresh/keyboard cycle)
      const rl = routeLabel();
      tui.setStatus(`${onlineStatus()}${rl ? `provider ${providerName} · model ${llmModel} · ${rl}` : `provider ${providerName} · model ${llmModel}`}`, 8);
    }
    return true;
  }
  if (line.trim() === "/queue") {
    const tasks = listTasks();
    if (!tasks.length) {
      print(`${colors.dim}task queue is empty — offline tasks will be queued here automatically${colors.reset}`);
      return true;
    }
    print(`\n${colors.bold}Task queue (${tasks.length})${colors.reset}${online ? "" : `${colors.dim} — offline; will drain when online${colors.reset}`}`);
    for (const t of tasks) {
      const when = new Date(t.createdAt).toLocaleTimeString();
      const badge =
        t.status === "done" ? colors.green + "done" : t.status === "failed" ? colors.red + "failed" : t.status === "running" ? colors.yellow + "running" : colors.cyan + "queued";
      print(`  ${colors.gray}${t.id}${colors.reset} ${badge}${colors.reset} ${colors.dim}${when} · ${String(t.userMessage).slice(0, 70)}${colors.reset}`);
    }
    return true;
  }
  if (line === "/auto" || line.startsWith("/auto ")) {
    const arg = line.slice("/auto".length).trim();
    const parsed = parseAutoArgs(tokenizeAutoArgs(arg));
    if (parsed.flags.help || !arg) {
      print(`\n${colors.bold}Usage:${colors.reset} ${colors.green}/auto [options] <goal>${colors.reset}`);
      print(`  Runs the agent unattended: it keeps working across turns until it declares the goal`);
      print(`  done (AUTONOMOUS_DONE), --done-when passes, or a budget runs out. ctrl-c interrupts.`);
      print(`  ${colors.dim}--done-when <cmd>${colors.reset}      shell check that must exit 0; failure is fed back and the loop continues`);
      print(`  ${colors.dim}--max-iterations <n>${colors.reset}  max model turns (default ${AUTO_DEFAULT_MAX_ITERATIONS}, cap ${AUTO_MAX_ITERATIONS})`);
      print(`  ${colors.dim}--max-minutes <n>${colors.reset}     wall-clock budget (default ${AUTO_DEFAULT_MAX_MINUTES}; 0 = none)`);
      print(`  ${colors.dim}--max-steps <n>${colors.reset}       per-turn tool-step cap`);
      print(`  ${colors.dim}--approve-asks${colors.reset}        approve permission-model "ask" requests (default: refused)`);
      print(`  ${colors.dim}--allow-destructive / --allow-network${colors.reset}  lift those guards for this run only`);
      print(`  ${colors.dim}background run + log file: vibecoder auto --detach --log <file> "<goal>"${colors.reset}`);
      return true;
    }
    if (parsed.error) {
      print(`${colors.red}/auto: ${parsed.error}${colors.reset} ${colors.dim}— try /auto --help${colors.reset}`);
      return true;
    }
    if (!router || !rootConfig) {
      print(`${colors.red}router not initialised — try again in a moment${colors.reset}`);
      return true;
    }
    if (!tui) {
      print(`${colors.red}/auto needs the interactive TUI — use \`vibecoder auto [options] "<goal>"\` from the CLI${colors.reset}`);
      return true;
    }
    const flags = parsed.flags;
    const goal = parsed.goal;
    if (flags.log) print(`${colors.dim}note: --log is ignored inside the TUI — use \`vibecoder auto --log <file>\` for a log file${colors.reset}`);
    try {
      const cp = await createCheckpoint({ sessionId: checkpointSessionId(), cwd, label: `auto: ${goal.replace(/\s+/g, " ").slice(0, 40)}` });
      print(`${colors.dim}↺ restore point #${cp.id} before this run — /rewind to come back${colors.reset}`);
    } catch {
      /* checkpointing is best-effort */
    }
    const ac = new AbortController();
    activeAbort = ac;
    const prevMaxSteps = maxSteps;
    if (flags.maxStepsPerTurn) maxSteps = flags.maxStepsPerTurn;
    const permCfg = {
      permissions: {
        destructive: flags.allowDestructive ? ("allow" as const) : permissions.destructive,
        network: flags.allowNetwork ? ("allow" as const) : permissions.network,
        filesystem: permissions.filesystem,
        exposeSecrets: permissions.exposeSecrets,
        rules: permissions.rules,
      },
    };
    const basePrompt = `${systemPrompt}${contextPrompt(heavyContextAllowance())}${environmentPrompt()}`;
    tui.printToScrollback("");
    tui.separator();
    tui.printToScrollback(
      `${colors.bold}${colors.cyan}⟳ auto: ${goal}${colors.reset} ${colors.dim}${flags.doneWhen ? `· done when: ${flags.doneWhen} ` : ""}· up to ${flags.maxIterations} iteration(s)${flags.maxMinutes > 0 ? ` / ${flags.maxMinutes} min` : ""}${flags.approveAsks ? " · approving asks" : ""}${colors.reset}`,
    );
    tui.busy = true;
    tui.setStatus(`auto — starting… (ctrl-c to interrupt)`, 8);
    let result: AutoRunResult | null = null;
    const cleanStream = createMarkerFilter((t) => tui.streamText(t, 7));
    try {
      result = await runAutonomousLoop(
        { config: rootConfig, router, permissions: permCfg, cwd, signal: ac.signal, trace: trace ?? undefined },
        {
          goal,
          doneWhen: flags.doneWhen,
          maxIterations: flags.maxIterations,
          maxMinutes: flags.maxMinutes,
          maxStepsPerTurn: flags.maxStepsPerTurn,
          approveAsks: flags.approveAsks,
          systemPrompt: basePrompt,
          initialMessages: messages,
          compactionSummary: compactionDigest,
          onModelText: (t) => cleanStream.push(t),
          onIterationStart: (i, max) => {
            tui.setStatus(`auto ${i}/${max} — working… (ctrl-c to interrupt)`, 8);
            if (i > 1) tui.printToScrollback(`${colors.dim}── iteration ${i}/${max} ──${colors.reset}`);
          },
          onToolStart: (name, args) => {
            tui.printToScrollback(`${colors.yellow}⚡ ${name}${colors.reset} ${colors.gray}${brief(args)}${colors.reset}`);
            const preview = diffPreview(name, args);
            if (preview) for (const l of preview) tui.printToScrollback(l);
          },
          onToolEnd: (name, resultText) => {
            const firstLine = resultText.split("\n")[0].slice(0, 90);
            tui.printToScrollback(`${colors.gray}  └ ${firstLine}${resultText.includes("\n") ? "…" : ""}${colors.reset}`);
          },
          onTurnEnd: () => {
            cleanStream.flush();
            tui.endStream();
          },
          onVerify: (v) => {
            const badge = v.passed ? `${colors.green}✓` : `${colors.red}✗`;
            const detail = v.timedOut ? "timed out" : `exit ${v.exitCode ?? "?"}`;
            tui.printToScrollback(`${badge} completion check${colors.reset} ${colors.gray}\`${v.command}\` — ${detail} (${(v.ms / 1000).toFixed(1)}s)${colors.reset}`);
            if (!v.passed && v.output) for (const l of v.output.split("\n").slice(-8)) tui.printToScrollback(`  ${colors.gray}${l.slice(0, 160)}${colors.reset}`);
          },
          onNotice: (t) => tui.printToScrollback(`${colors.dim}${t}${colors.reset}`),
        },
      );
    } catch (err: any) {
      tui.printToScrollback(`${colors.red}${err?.message ?? String(err)}${colors.reset}`);
    } finally {
      activeAbort = null;
      maxSteps = prevMaxSteps;
      tui.endStream();
      tui.busy = false;
    }
    if (result) {
      messages = result.messages;
      if (result.compactionSummary) compactionDigest = result.compactionSummary;
      const clean = result.status === "done" || result.status === "verified";
      pendingTask = clean ? undefined : { request: goal, reason: pendingReasonForAuto(result.status), toolCalls: result.toolCalls, at: Date.now() };
      recordCost({
        provider: result.provider,
        model: result.model,
        inputTokens: result.usage.promptTokens,
        outputTokens: result.usage.completionTokens,
        reasoningTokens: result.usage.reasoningTokens,
        estimatedCostUsd: result.estimatedCostUsd,
      });
      if (result.usage.promptTokens || result.usage.completionTokens) printTurnCost(result.usage, result.toolCalls, result.estimatedCostUsd ?? null, tui);
      const secs = (result.durationMs / 1000).toFixed(1);
      const badge = clean ? `${colors.green}✓` : `${colors.yellow}■`;
      tui.printToScrollback(
        `${badge} auto ${autoStatusText(result.status)}${colors.reset} ${colors.dim}· ${result.iterations.length} iteration(s) · ${result.steps} step(s) · ${result.toolCalls} tool call(s) · ${secs}s${result.reason ? ` · ${result.reason}` : ""}${colors.reset}`,
      );
      persistLast();
    }
    const rl = routeLabel();
    tui.setStatus(`${onlineStatus()}${planTag()}${rl ? rl + " · " : ""}approve ${tui.approveMode === "on" ? "on" : "off"}${taskActive ? " · task in progress" : ""}${contextPct()} · PgUp/PgDn scroll`, 8);
    return true;
  }
  if (line.startsWith("/task")) {
    let arg = line.slice("/task".length).trim();
    if (!arg) {
      print(`\n${colors.bold}Usage:${colors.reset} ${colors.green}/task [--agent <name>] [--worktree] <prompt> ;; <prompt> …${colors.reset}`);
      print(`  Runs ${colors.bold}one isolated child loop per prompt${colors.reset}, in parallel (max 4).`);
      print(`  Each child: its own budget (12 steps), a 120s timeout, unattended permissions`);
      print(`  (workspace scope, nothing to prompt for), and — with --trace — a sibling`);
      print(`  trace file (…task-N.jsonl) it records into.`);
      print(`  ${colors.dim}--agent <name>${colors.reset}  use a preset from .vibecoder/agents/<name>.md or ~/.vibecoder/agents/<name>.md as the child system prompt`);
      print(`  ${colors.dim}--worktree${colors.reset}      run each child in its own detached git worktree (kept on success, removed on failure)`);
      const presets = listAgentPresets(cwd);
      if (presets.length) {
        print(`\n  ${colors.bold}Agent presets${colors.reset}`);
        for (const p of presets) print(`    ${colors.green}${p.name}${colors.reset} ${colors.dim}(${p.scope}${p.worktree ? ", worktree" : ""}${p.budget ? `, budget ${p.budget}` : ""})${p.description ? ` — ${p.description}` : ""}${colors.reset}`);
      }
      print(`\n  ${colors.bold}Parallel is safe${colors.reset}:  disjoint files or areas, read-only work, research.`);
      print(`  ${colors.bold}Keep it serial${colors.reset}:   anything mutating shared state — same files, git,`);
      print(`  .env, the queue. Run /task once per prompt, one at a time, instead.`);
      return true;
    }
    if (!router || !rootConfig) {
      print(`${colors.red}router not initialised — try again in a moment${colors.reset}`);
      return true;
    }
    let useWorktree = false;
    let agentName: string | undefined;
    for (;;) {
      if (/^--worktree\b/.test(arg)) {
        useWorktree = true;
        arg = arg.replace(/^--worktree\b/, "").trim();
        continue;
      }
      const am = /^--agent\s+(\S+)/.exec(arg);
      if (am) {
        agentName = am[1];
        arg = arg.slice(am[0].length).trim();
        continue;
      }
      break;
    }
    const preset = agentName ? loadAgentPreset(cwd, agentName) : null;
    if (agentName && !preset) {
      print(`${colors.red}unknown agent preset "${agentName}"${colors.reset} — looked in .vibecoder/agents/ and ~/.vibecoder/agents/${colors.reset}`);
      return true;
    }
    if (preset?.worktree) useWorktree = true;
    const prompts = arg.split(";;").map((s) => s.trim()).filter(Boolean);
    if (!prompts.length) {
      print(`${colors.red}no prompts given${colors.reset}`);
      return true;
    }
    if (prompts.length > 4) {
      print(`${colors.red}at most 4 prompts per /task — run the rest in a follow-up call${colors.reset}`);
      return true;
    }
    print(`${colors.dim}running ${prompts.length} child loop(s) in parallel${preset ? ` as ${preset.name}` : ""}${useWorktree ? " in worktrees" : ""}…${colors.reset}`);
    const deps: QueueRunnerDeps = { config: rootConfig, router };
    const startedAt = Date.now();
    const results = await Promise.all(
      prompts.map(async (p, i) => {
        let childCwd = cwd;
        let wt: Awaited<ReturnType<typeof createWorktree>> | null = null;
        if (useWorktree) {
          const created = await createWorktree(cwd);
          if (!created.ok) return { r: { ok: false, finalText: "", steps: 0, toolCalls: 0, ms: 0, error: `worktree: ${created.error}` }, wt: null as string | null };
          childCwd = created.worktree.path;
          wt = created;
        }
        const r = await runChildLoop(
          { prompt: p, cwd: childCwd, systemPrompt: preset?.systemPrompt, budget: preset?.budget, trace: trace?.subTrace(`task-${i + 1}`) ?? undefined },
          deps,
        );
        let wtPath: string | null = null;
        if (wt && wt.ok) {
          if (r.ok) wtPath = wt.worktree.path;
          else await wt.worktree.remove();
        }
        return { r, wt: wtPath };
      }),
    );
    for (const [i, { r, wt }] of results.entries()) {
      const badge = r.ok ? `${colors.green}ok` : `${colors.red}FAILED`;
      const why = r.error ? ` · ${r.error}` : "";
      print(
        `\n${colors.bold}child ${i + 1}${colors.reset} ${badge}${colors.reset} ` +
          `${colors.dim}${r.steps} step(s) · ${r.toolCalls} tool call(s) · ${(r.ms / 1000).toFixed(1)}s${why}${colors.reset}`,
      );
      const body = (r.finalText || (r.error ? `error: ${r.error}` : "(no output)")).trim();
      for (const l of body.split("\n")) print(`  ${l}`);
      if (wt) print(`  ${colors.cyan}worktree (kept):${colors.reset} ${wt}`);
    }
    const okCount = results.filter((x) => x.r.ok).length;
    print(
      `\n${colors.dim}${okCount}/${results.length} children succeeded in ${((Date.now() - startedAt) / 1000).toFixed(1)}s${colors.reset}`,
    );
    return true;
  }
  if (line.trim() === "/run-now" || line.trim() === "/drain") {
    if (!router || !rootConfig) {
      print(`${colors.red}router not initialised — try again in a moment${colors.reset}`);
      return true;
    }
    print(online ? `${colors.dim}draining queued tasks… (destination: router heavy model)${colors.reset}` : `${colors.dim}terminal is offline — /run-now attempts the queue anyway; it will retry when online${colors.reset}`);
    await inAppDrain();
    print(`${colors.green}drain complete${colors.reset}`);
    return true;
  }
  if (line.trim() === "/cost" || line.trim() === "/usage") {
    print(costReportText());
    return true;
  }
  if (line.trim() === "/todos") {
    print(getTodos().length ? `\n${colors.bold}Todos${colors.reset}\n${formatTodos()}` : `${colors.dim}no todos — the agent updates them with todo_write on multi-step tasks${colors.reset}`);
    return true;
  }
  if (line.trim() === "/context") {
    const fullCtx = contextPrompt();
    // Same clamp a chat-route turn applies (toolless, chat-side limits).
    const ctxBlock = contextPrompt(contextAllowance(maxInputTokens, maxInputTokensPerMinute, false));
    const sysTokens = estimateTokens(`${systemPrompt}${ctxBlock}${environmentPrompt()}`);
    const msgTokens = estimateMessagesTokens(messages);
    const digestTokens = compactionDigest ? estimateTokens(compactionDigest) : 0;
    const toolsTokens = estimateTokens(JSON.stringify(listTools()));
    const used = sysTokens + msgTokens + digestTokens + toolsTokens;
    print(`\n${colors.bold}Context window${colors.reset}`);
    print(`  messages : ${messages.length} message(s) · ~${msgTokens.toLocaleString()} tokens`);
    const clamped = fullCtx.length > ctxBlock.length ? `, clamped from ${fullCtx.length.toLocaleString()}` : "";
    print(`  system   : ~${sysTokens.toLocaleString()} tokens (project instructions: ${ctxBlock ? `${ctxBlock.length} chars${clamped}` : "none found"})`);
    print(`  tools    : ${listTools().length} tool(s) · ~${toolsTokens.toLocaleString()} tokens ${colors.dim}(not sent on chat-route turns)${colors.reset}`);
    print(`  digest   : ${compactionDigest ? `~${digestTokens.toLocaleString()} tokens (compacted earlier turns)` : "none"}`);
    print(`  total    : ~${used.toLocaleString()} tokens${maxInputTokens ? ` of ${maxInputTokens.toLocaleString()} input budget (${Math.round((used / maxInputTokens) * 100)}%)` : ""}`);
    print(`  ${colors.dim}/compact folds older history into a summary now${colors.reset}`);
    return true;
  }
  if (line.trim() === "/compact") {
    const firstUserIdx = messages.findIndex((m) => m.role === "user");
    const tailCount = 2;
    const foldEnd = Math.max(0, messages.length - tailCount);
    if (messages.length < 4 || foldEnd <= 1) {
      print(`${colors.dim}conversation is too short to compact${colors.reset}`);
      return true;
    }
    const firstUser = firstUserIdx >= 0 && firstUserIdx < foldEnd ? messages[firstUserIdx] : null;
    const source = messages.slice(0, foldEnd).filter((_, i) => i !== firstUserIdx);
    if (!source.length) {
      print(`${colors.dim}nothing to fold${colors.reset}`);
      return true;
    }
    print(`${colors.dim}compacting ${source.length} message(s) into a summary digest…${colors.reset}`);
    const summary = await summarizeHistory(providerStream, {
      model: llmModel,
      source,
      existing: compactionDigest,
      budgetTokens: maxInputTokens ?? 16000,
    });
    if (!summary || !summary.text.trim()) {
      print(`${colors.red}compaction failed${colors.reset} ${colors.dim}— provider returned no summary; history left untouched${colors.reset}`);
      return true;
    }
    compactionDigest = summary.text;
    const tail = messages.slice(foldEnd);
    messages = firstUser ? [firstUser, ...tail] : tail;
    persistLast();
    print(
      `${colors.green}compacted${colors.reset} — folded ${source.length} message(s) into a ${summary.text.length}-char digest (task statement + latest exchange kept; persisted with the session)`,
    );
    return true;
  }
  if (line.trim() === "/export" || line.startsWith("/export ")) {
    const arg = line.slice("/export".length).trim();
    if (arg === "--help") {
      print(`usage: /export [file] — write the transcript as markdown (default: vibecoder-transcript-<session>.md in the workspace)`);
      return true;
    }
    const safeId = (sessionId || "session").replace(/[^A-Za-z0-9._-]/g, "_");
    const outPath = pathResolve(cwd, arg || `vibecoder-transcript-${safeId}.md`);
    const md = [
      `# Vibecoder session transcript`,
      ``,
      `- date: ${new Date().toISOString()}`,
      `- provider/model: ${providerName}/${llmModel}`,
      `- cwd: ${cwd}`,
      ``,
      ...messages.flatMap((m) => {
        const who = m.role === "user" ? "## User" : m.role === "assistant" ? "## Assistant" : `## ${m.role}${m.name ? ` (${m.name})` : ""}`;
        const body = typeof m.content === "string" ? m.content : "";
        return [who, "", body || "(empty)", ""];
      }),
    ].join("\n");
    try {
      writeFileSync(outPath, md, "utf8");
      print(`${colors.green}exported${colors.reset} ${messages.length} message(s) → ${outPath}`);
    } catch (err: any) {
      print(`${colors.red}export failed:${colors.reset} ${err?.message ?? err}`);
    }
    return true;
  }
  if (line.trim() === "/init" || line.startsWith("/init ")) {
    const force = /\B--force\b/.test(line);
    const target = join(cwd, "AGENTS.md");
    if (existsSync(target) && !force) {
      print(`${colors.yellow}AGENTS.md already exists${colors.reset} ${colors.dim}at ${target} — edit it directly, or run /init --force to regenerate${colors.reset}`);
      return true;
    }
    print(`${colors.dim}scanning the workspace and drafting AGENTS.md…${colors.reset}`);
    const overview = buildRepoOverview(cwd);
    let text = "";
    try {
      const res = await providerStream(
        {
          model: llmModel,
          messages: [
            {
              role: "system",
              content:
                "You write AGENTS.md files: concise project instructions for an AI coding agent. Include project purpose, tech stack, build/test/run commands (only ones evidenced in the files), an architecture map (key files and dirs), conventions and gotchas. Use markdown headings and short bullets. No fluff, no invented commands.",
            },
            { role: "user", content: `Workspace: ${cwd}\n\nObserved files:\n${overview}\n\nWrite AGENTS.md.` },
          ],
          temperature: 0.2,
          max_tokens: 1200,
        },
        () => {},
      );
      text = (res.text ?? "").trim();
    } catch (err: any) {
      print(`${colors.red}/init failed:${colors.reset} ${err?.message ?? err}`);
      return true;
    }
    if (!text) {
      print(`${colors.red}/init failed:${colors.reset} model returned nothing`);
      return true;
    }
    try {
      writeFileSync(target, text.endsWith("\n") ? text : text + "\n", "utf8");
      print(`${colors.green}wrote${colors.reset} ${target} (${text.length} chars) — loaded into the system prompt from the next turn`);
    } catch (err: any) {
      print(`${colors.red}/init failed to write:${colors.reset} ${err?.message ?? err}`);
    }
    return true;
  }
  if (line.startsWith("/")) {
    // Registered slash commands (/brag, /graphify) and user-defined prompt
    // templates (.vibecoder/commands/<name>.md) run before the unknown fallback.
    if (await dispatchSlashCommand(line, tui)) {
      const inject = process.env.BRAG_INJECT_FILE;
      if (inject) {
        delete process.env.BRAG_INJECT_FILE;
        try {
          const instruction = readFileSync(inject, "utf8");
          unlinkSync(inject);
          await runPrompt(instruction, tui);
        } catch {
          /* injected file missing — command already reported its own status */
        }
      }
      return true;
    }
    const custom = loadCustomCommand(line);
    if (custom) {
      await runPrompt(custom, tui);
      return true;
    }
    print(`${colors.red}unknown command: ${line} — try /help${colors.reset}`);
    return true;
  }
  return false;
}

async function runPrompt(userInput: string, tui?: TUI): Promise<void> {
  const pre = await runHooks({ kind: "beforePrompt", context: { cwd, messages, toolCtx: { cwd } }, userInput });
  if (pre.blocked) {
    const note = `BLOCKED by beforePrompt hook: ${pre.reason ?? "no reason given"}`;
    lastTurnReport = { blocked: true, reason: pre.reason ?? null, text: "", error: note, provider: providerName, model: llmModel, aborted: false, steps: 0, toolCalls: 0, usage: null, estimatedCostUsd: null };
    if (tui) tui.printToScrollback(`${colors.red}${note}${colors.reset}`);
    else if (!jsonOutput) process.stdout.write(`${colors.red}${note}${colors.reset}\n`);
    return;
  }
  const mention = expandAtMentions(userInput, cwd);
  const userMessage: Message = { role: "user", content: mention.text };
  if (pendingImages.length) {
    userMessage.images = pendingImages.slice();
    pendingImages = [];
  }
  messages.push(userMessage);
  // Mark the task pending *before* the agent starts, so a turn killed by a
  // closed terminal or a killed process still leaves the session marked
  // unfinished. Without this, the only surviving evidence is a transcript that
  // simply stops, which is exactly what `--resume` could not interpret before.
  pendingTask = { request: userInput, reason: "interrupted", toolCalls: 0, at: Date.now() };

  // Echo the turn before any routing or checkpoint work: the human pressed
  // Enter and needs to see the message land immediately, not seconds later.
  if (tui) {
    tui.printToScrollback("");
    tui.separator();
    tui.printToScrollback(`${colors.bold}${colors.cyan}❯ ${userInput}${colors.reset}`);
    tui.busy = true;
    tui.setStatus(`router ${routerMode}${taskActive ? " · task" : ""} — routing…  (ctrl-c to interrupt)`, 8);
  }

  let turnProvider = providerStream;
  let turnModel = llmModel;
  // The provider name has to travel with the turn: cost rates are per-provider,
  // and a heavy-route turn runs on a different (usually dearer) model than the
  // chat default, so pricing the turn with the global provider name would
  // misreport it.
  let turnProviderName = providerName;
  let turnMaxInput = maxInputTokens;
  let turnMaxInputPerMinute = maxInputTokensPerMinute;
  let heavyRoute = false;
  let routeNote = "";
  if (router) {
    // The first connectivity probe may still be running behind the TUI; settle
    // it before deciding online vs offline for this turn.
    if (onlineReady && !onlineChecked) await onlineReady;
    // Offline: tasks are queued for later; everything else chats on the local model.
    if (!online) {
      const c = classifyMessage(userInput);
      if (c === "heavy") {
        if (ollamaReady) await ollamaReady;
        await queueOfflineTask(mention.text, tui);
        // The turn is queued, not answered here — don't leave an unanswered
        // user turn lingering in the conversation history.
        messages.pop();
        lastTurnReport = { queued: true, text: "", provider: turnProviderName, model: turnModel, aborted: false, steps: 0, toolCalls: 0, usage: null, estimatedCostUsd: null };
        if (tui) {
          tui.busy = false;
          tui.setStatus(idleStatusText(tui), 8);
        }
        return;
      }
      const off = router.resolveOffline(userInput);
      turnProvider = off.provider.streamChat.bind(off.provider);
      turnModel = off.model;
      turnProviderName = off.providerName;
      turnMaxInput = off.maxInputTokens;
      turnMaxInputPerMinute = off.maxInputTokensPerMinute;
      setRuntimeIdentity(off.providerName, off.model);
      routeNote = `→ offline local: ${off.providerName}/${off.model}`;
    } else {
      const route = await router.resolve(userInput, routerMode, taskActive);
      turnProvider = route.provider.streamChat.bind(route.provider);
      turnModel = route.model;
      turnProviderName = route.providerName;
      turnMaxInput = route.maxInputTokens;
      turnMaxInputPerMinute = route.maxInputTokensPerMinute;
      heavyRoute = router.isHeavy(route);
      setRuntimeIdentity(route.providerName, route.model);
      routeNote = `→ ${heavyRoute ? "heavy" : "chat"}: ${route.providerName}/${route.model}`;
      // Why this route. The classifier is a blunt keyword matcher, so a misroute
      // is otherwise invisible: the user sees the wrong model and no reason for
      // it. One clause, and only when the verdict came from the fallback (task
      // continuation) rather than from the classifier.
      if (!heavyRoute) {
        const why = classifyMessageWhy(userInput);
        if (why.intent === "heavy") routeNote += ` ${colors.yellow}(classifier said heavy: ${why.reason})${colors.reset}`;
      }
    }
  }

  if (tui) {
    if (routeNote) tui.printToScrollback(`${colors.dim}${routeNote}${colors.reset}`);
    tui.setStatus(`router ${routerMode}${taskActive ? " · task" : ""}${heavyRoute ? " · heavy" : ""} — thinking…  (ctrl-c to interrupt)`, 8);
  } else if (!jsonOutput) {
    process.stdout.write(`${colors.cyan}● ${turnModel}${colors.reset}${routeNote ? ` ${colors.dim}${routeNote}${colors.reset}` : ""}\n`);
  }

  // Auto restore point before the turn touches anything: one per turn, labelled
  // with the prompt so /rewind can find it. Best-effort — a failure here must
  // not block the turn.
  try {
    const cp = await createCheckpoint({
      sessionId: checkpointSessionId(),
      cwd,
      label: `auto: ${userInput.replace(/\s+/g, " ").slice(0, 40)}`,
    });
    if (pendingTask) pendingTask.checkpointId = cp.id;
    if (tui) tui.printToScrollback(`${colors.dim}↺ restore point #${cp.id} before this turn — /rewind to come back${colors.reset}`);
  } catch {
    /* checkpointing is best-effort */
  }

  // Plan mode applies to this turn only; consume the pending request so the
  // following turn can execute whatever plan the human approved.
  const thisTurnIsPlan = planPhaseNextTurn;
  planPhaseNextTurn = false;
  const routeHasTools = heavyRoute || thisTurnIsPlan;
  // Extension tools (MCP/plugins) may still be connecting behind the TUI; a
  // tool-bearing turn must see them before budgets and tool schemas are built.
  if (routeHasTools && extensionsReady) await extensionsReady;
  const ctxBlock = contextPrompt(contextAllowance(turnMaxInput, turnMaxInputPerMinute, routeHasTools));
  // Weather belongs in the live environment block so even tool-less chat turns
  // can answer "what's the weather" from the prompt instead of guessing.
  await ensureWeatherFor(userInput);
  const baseSystemPrompt = `${systemPrompt}${ctxBlock}${environmentPrompt()}\n\n${identityPrompt(turnProviderName, turnModel)}`;
  const turnSystemPrompt = thisTurnIsPlan ? baseSystemPrompt + "\n\n" + PLAN_MODE_PROMPT : baseSystemPrompt;

  let aborted = false;
  const ac = new AbortController();
  activeAbort = ac;
  const startedAt = Date.now();
  let streaming = false;
  let reasoningShown = false;
  const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let spin = 0;
  const statusTimer = tui
    ? setInterval(() => {
        const secs = Math.round((Date.now() - startedAt) / 1000);
        const label = streaming ? "thinking" : "connecting";
        tui?.setStatus(`${spinnerFrames[spin++ % spinnerFrames.length]} ${label}… ${secs}s (ctrl-c to interrupt)`, 8);
      }, 120)
    : null;

  // Sides already asked for this turn, starting with the one the router chose.
  // Handed to fallbackSide so a second switch moves on to the next candidate
  // (heavy → chat → offline) instead of bouncing back to the side that failed.
  const failoverTried: Array<{ providerName: string; model: string }> = [
    { providerName: turnProviderName, model: turnModel },
  ];

  try {
    const result = await runAgent(
      {
        provider: turnProvider,
        systemPrompt: turnSystemPrompt,
        model: turnModel,
        initialMessages: messages,
        toolCtx: {
          cwd,
          signal: ac.signal,
          permissions,
          diagnostics: rootConfig?.diagnostics,
          planPhase: thisTurnIsPlan,
          trace: trace ?? undefined,
          // Fan-out children: built per call so a null router/config is a
          // refusal inside the tool ("child loops not available"), not a crash.
          runChild: (spec) => {
            if (!router || !rootConfig) {
              throw new Error("router not initialised");
            }
            return runChildLoop(spec, { config: rootConfig, router });
          },
        },
        signal: ac.signal,
        chatOptions: {
          temperature: chatTemperature,
          max_tokens: chatMaxTokens,
        },
        maxInputTokens: turnMaxInput,
        maxInputTokensPerMinute: turnMaxInputPerMinute,
        // Chat-route turns don't ship the 32 tool schemas (~4.5k tokens): they
        // push a simple greeting to ~6k input tokens and a second turn within
        // the minute trips Groq's 7k ITPM limit (429 + ~30s retry sleep).
        noTools: !routeHasTools,
        // maxCostUsd was validated in config and then never read by anything, so
        // setting a cap had no effect whatsoever. Hand the loop the limit and the
        // rates it needs to evaluate it.
        maxCostUsd: rootConfig?.maxCostUsd,
        costRates: ratesPerMillion(turnProviderName, turnModel),
        // Mid-turn failover: when the active provider hits a daily quota or dies
        // repeatedly, continue the turn on another configured side instead of
        // stranding a half-built task. Cost rates travel with the switch so the
        // cap keeps being evaluated against the model actually answering.
        onProviderFailover: async () => {
          if (!router || !rootConfig) return null;
          const fb = router.fallbackSide(failoverTried);
          if (!fb) return null;
          failoverTried.push({ providerName: fb.providerName, model: fb.model });
          return {
            provider: fb.provider.streamChat.bind(fb.provider),
            model: fb.model,
            costRates: ratesPerMillion(fb.providerName, fb.model),
            maxInputTokens: fb.maxInputTokens,
            maxInputTokensPerMinute: fb.maxInputTokensPerMinute,
          };
        },
        compactionSummary: compactionDigest,
        trace: trace ?? undefined,
      },
      {
        maxSteps,
        onModelText: (t) => {
          streaming = true;
          if (tui) tui.streamText(t, 7);
          else if (!jsonOutput) process.stdout.write(t);
        },
        onReasoning: (t) => {
          if (tui) {
            if (!reasoningShown) {
              tui.printToScrollback(`${colors.dim}[reasoning]${colors.reset}`);
              reasoningShown = true;
            }
            tui.streamText(t, 8);
          }
        },
        onToolStart: (name, args) => {
          streaming = true;
          if (tui) tui.printToScrollback(`${colors.yellow}⚡ ${name}${colors.reset} ${colors.gray}${brief(args)}${colors.reset}`);
          else if (!jsonOutput) process.stdout.write(`\n${colors.yellow}⚡ ${name}${colors.reset} ${colors.gray}${brief(args)}${colors.reset}\n`);
          // Diff preview for file edits, so the user can see what is about to
          // change while it happens.
          const preview = diffPreview(name, args);
          if (preview) {
            if (tui) for (const l of preview) tui.printToScrollback(l);
            else if (!jsonOutput) process.stdout.write(preview.join("\n") + "\n");
          }
        },
        onToolEnd: (name, resultText) => {
          const firstLine = resultText.split("\n")[0].slice(0, 90);
          if (tui) tui.printToScrollback(`${colors.gray}  └ ${firstLine}${resultText.includes("\n") ? "…" : ""}${colors.reset}`);
          else if (!jsonOutput) process.stdout.write(`${colors.gray}[${name} → ${firstLine}${resultText.includes("\n") ? "…" : ""}]${colors.reset}\n`);
        },
        onTrimmed: (trimmed, truncatedChars) => {
          if (jsonOutput) return;
          const note = `(trimmed ${trimmed} message(s)${truncatedChars ? `, truncated ${truncatedChars} chars` : ""} to fit the input token budget)`;
          if (tui) tui.printToScrollback(`${colors.dim}${note}${colors.reset}`);
          else process.stdout.write(`${colors.dim}${note}${colors.reset}\n`);
        },
        onCompact: (info) => {
          if (jsonOutput) return;
          const note = `(compacted: folded ${info.foldedMessages} older message(s) into a summary — earlier findings stay available, /resume carries the summary forward)`;
          if (tui) tui.printToScrollback(`${colors.dim}${note}${colors.reset}`);
          else process.stdout.write(`${colors.dim}${note}${colors.reset}\n`);
        },
        confirmTool: async (name, args, reason) => {
          // A permission-model request (destructive: "ask") prompts even when
          // blanket approval is off. The user opted into being consulted for
          // destructive commands, so honouring that means actually consulting
          // them — otherwise "ask" is a no-op, which is what it used to be.
          if (!tui) {
            if (!reason) return true;
            if (!lineConfirm) return false;
            return lineConfirm(name, args, reason);
          }
          if (tui.approveMode === "off" && !reason) return true;
          const why = reason ? ` ${colors.dim}— ${reason}${colors.reset}` : "";
          const ans = await tui.askConfirm(
            `${colors.yellow}${name}${colors.reset} ${colors.gray}${brief(args)}${colors.reset}${why}`,
          );
          if (ans === "all") {
            tui.approveMode = "off";
            // Remember the approval for the rest of the session: shell commands
            // by exact command string, everything else by tool name.
            const isShell = name === "bash" || name === "bash_background";
            const rule = isShell
              ? { tool: name, match: escapeGlob(String(args.command ?? "")), action: "allow" as const }
              : { tool: name, match: "*", action: "allow" as const };
            if (!permissions.rules.some((r) => r.tool === rule.tool && r.match === rule.match && r.action === "allow")) {
              permissions.rules.push(rule);
            }
            tui.printToScrollback(`${colors.dim}remembered: allow ${rule.tool} ${rule.match}${colors.reset}`);
          }
          return ans !== "no";
        },
        onDone: (res) => {
          if (tui) tui.endStream();
          aborted = res.finishReason === "aborted";
        },
      },
    );

    const isPlan = thisTurnIsPlan && isPlanOutput(result.finalText);
    messages.push({ role: "assistant", content: isPlan ? stripPlanEnvelope(result.finalText) : result.finalText });
    lastTurnReport = {
      text: isPlan ? stripPlanEnvelope(result.finalText) : result.finalText,
      provider: turnProviderName,
      model: turnModel,
      modelAfterFailover: result.failoverTo ?? null,
      route: heavyRoute ? "heavy" : "chat",
      finishReason: result.finishReason ?? null,
      aborted: result.aborted,
      steps: result.steps,
      toolCalls: result.toolCalls,
      usage: result.usage ?? null,
      estimatedCostUsd: result.estimatedCostUsd ?? null,
      costCapHit: result.costCapHit ?? null,
    };
    // Keep the freshest digest; an aborted/failed turn still returns whatever
    // was folded before the stop, and losing that would re-fold it next turn.
    if (result.compactionSummary) compactionDigest = result.compactionSummary;
    // Sticky-heavy is only meant to survive an unfinished task. A turn that
    // ended cleanly with an answer releases it so the next ambiguous message
    // is routed on its own merits again.
    if (result.aborted || (!result.costCapHit && !result.costCapUnavailable && result.finalText.trim())) taskActive = false;
    else taskActive = heavyRoute && result.toolCalls > 0;
    void aborted;
    // Fold the turn's tokens into the session ledger. This was never called, so
    // every turn looked free and /about reported nothing.
    if (result.usage || result.estimatedCostUsd === null) {
      recordCost({
        provider: turnProviderName,
        model: turnModel,
        inputTokens: result.usage?.promptTokens ?? 0,
        outputTokens: result.usage?.completionTokens ?? 0,
        reasoningTokens: result.usage?.reasoningTokens ?? 0,
        estimatedCostUsd: result.estimatedCostUsd,
      });
    }
    // Distinguish "the model finished" from "we ran out of road". Only the
    // former should clear the pending marker, and only when the model actually
    // said something - a silent step-limit stop is not a finished task.
    if (!result.aborted && !result.costCapHit && !result.costCapUnavailable && result.finalText.trim()) {
      pendingTask = undefined;
    } else {
      pendingTask = {
        request: userInput,
        reason: result.costCapHit
          ? "cost_cap"
          : result.costCapUnavailable
            ? "cost_cap_unavailable"
            : result.aborted
              ? "aborted"
              : "max_steps",
        toolCalls: result.toolCalls,
        at: Date.now(),
      };
    }
    if (result.toolCalls > 0 && pendingTask && !jsonOutput) reportUnfinished(result, tui);
    // Per-turn cost line. A heavy turn can be dozens of provider calls, so seeing
    // only a cumulative figure at /about left no way to tell an expensive turn
    // from a cheap one until the fact.
    if (result.usage && !jsonOutput) {
      printTurnCost(result.usage, result.toolCalls, result.estimatedCostUsd ?? null, tui);
    }
    // Say when a plan is ready for review. This came from the Node-porting branch,
    // as did the plan-envelope stripping just above: the model wraps a plan in a
    // fenced <plan> envelope that is stripped before the transcript keeps it, so
    // without an explicit marker a plan reply reads like an ordinary answer and
    // nobody gets told the agent can now go execute it.
    if (isPlan) {
      const note = "plan ready - review it, then ask for the work (plan mode cleared itself, so the next turn can execute)";
      if (tui) tui.printToScrollback(`${colors.dim}${note}${colors.reset}`);
      else if (!jsonOutput) process.stdout.write(`\n${colors.dim}${note}${colors.reset}\n`);
    }
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    pendingTask = { request: userInput, reason: "error", toolCalls: 0, at: Date.now() };
    lastTurnReport = { error: msg, provider: turnProviderName, model: turnModel, aborted: false, steps: 0, toolCalls: 0, usage: null, estimatedCostUsd: null };
    if (tui) tui.printToScrollback(`${colors.red}${msg}${colors.reset}`);
    else if (!jsonOutput) process.stdout.write(`\n${colors.red}${msg}${colors.reset}\n`);
  } finally {
    if (statusTimer) clearInterval(statusTimer);
    activeAbort = null;
    reasoningShown = false;
    persistLast();
    if (tui) {
      tui.busy = false;
      const rl = routeLabel();
      tui.setStatus(`${onlineStatus()}${planTag()}${rl ? rl + " · " : ""}approve ${tui.approveMode === "on" ? "on" : "off"}${taskActive ? " · task in progress" : ""}${contextPct()} · PgUp/PgDn scroll`, 8);
    } else if (!jsonOutput) {
      process.stdout.write("\n");
    }
  }
}

/** One dim line under a finished turn: what it cost, and the running total. */
function printTurnCost(
  usage: { promptTokens: number; completionTokens: number; reasoningTokens: number },
  toolCalls: number,
  thisTurn: number | null,
  tui?: TUI,
): void {
  const s = costSummary();
  const total = `$${s.totalCostUsd.toFixed(4)}${s.unknownCostTurns ? ` + ${s.unknownCostTurns} unknown` : ""}`;
  const parts = [
    `in ${usage.promptTokens.toLocaleString()}`,
    `out ${usage.completionTokens.toLocaleString()}`,
  ];
  if (usage.reasoningTokens) parts.push(`reason ${usage.reasoningTokens.toLocaleString()}`);
  if (toolCalls) parts.push(`${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`);
  const msg =
    `${colors.dim}${thisTurn === null ? "cost unknown" : `~$${thisTurn.toFixed(4)} this turn`} (${parts.join(" · ")}) · ` +
    `session ${total} over ${s.turnCount} turn${s.turnCount === 1 ? "" : "s"} · estimate${colors.reset}`;
  if (tui) tui.printToScrollback(msg);
  else process.stdout.write(msg + "\n");
}

/** Tell the user the turn stopped short, and what they can do about it. */
function reportUnfinished(result: { toolCalls: number; aborted: boolean }, tui?: TUI): void {
  if (!pendingTask) return;
  const why =
    pendingTask.reason === "aborted"
      ? "was interrupted"
      : pendingTask.reason === "cost_cap"
        ? "stopped at the cost cap"
        : pendingTask.reason === "cost_cap_unavailable"
          ? "paused because cost usage could not be verified"
          : `hit the ${maxSteps}-step limit`;
  const msg =
    `${colors.yellow}⚠ task ${why}${colors.reset} ${colors.dim}after ${result.toolCalls} tool call${result.toolCalls === 1 ? "" : "s"}. ` +
    `The session is saved as unfinished — /diff shows what changed, /revert undoes it, /checkpoint takes a restore point.${colors.reset}`;
  if (tui) tui.printToScrollback(msg);
  else process.stdout.write(msg + "\n");
}

/** The same warning, for a session loaded back from disk. */
function printUnfinishedNote(p: PendingTask, print: (s: string) => void): void {
  const why =
    p.reason === "max_steps"
      ? `hit the step limit after ${p.toolCalls} tool call${p.toolCalls === 1 ? "" : "s"}`
      : p.reason === "aborted"
        ? "was interrupted"
        : p.reason === "error"
          ? "ended on an error"
          : p.reason === "cost_cap"
            ? "stopped at the cost cap"
            : "ended before finishing";
  print(`  ${colors.yellow}⚠ unfinished${colors.reset} ${colors.dim}the last task ${why}. Nothing after it ran.${colors.reset}`);
  print(`      ${colors.dim}request: ${p.request.slice(0, 120)}${colors.reset}`);
  const changed = sessionDiff(sessionId).files.length;
  print(
    `      ${colors.dim}/${changed ? `diff — ${changed} file(s) changed · ` : "diff — "}/checkpoint takes a restore point before you retry${colors.reset}`,
  );
}

function mainTUI(): void {
  const tui = new TUI(24, 80, {
    onSubmit: (line) => {
      void (async () => {
        try {
          if (await handleCommand(line, tui)) return;
          if (tui.busy) return;
          await runPrompt(line, tui);
        } catch (err: any) {
          tui.printToScrollback(`${colors.red}${err?.message ?? String(err)}${colors.reset}`);
        }
      })();
    },
    onAbort: () => {
      activeAbort?.abort();
      tui.setStatus("interrupting…", 3);
    },
    getCwd: () => cwd,
    getWelcome: () => welcomeLines(),
    getHeader: () => chatHeader(),
  });

  process.on("exit", () => tui.close());

  process.on("SIGINT", () => {
    persistLast();
    tui.close();
    process.exit(0);
  });

  tui.start();
  tuiRef = tui;
  tui.setStatus(idleStatusText(tui), 8);
  startWeather();
}

function mainLine(): void {
  console.log(banner(providerName, llmModel, cwd).join("\n"));
}

/** Most recent assistant reply in the transcript — what Ctrl+C copies when the
 *  prompt line is empty. */
function lastAssistantText(): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && typeof m.content === "string" && m.content.trim()) return m.content.trim();
  }
  return null;
}

function mainLineInteractive(): void {
  const PROMPT = `${colors.green}❯${colors.reset} `;
  console.log(banner(providerName, llmModel, cwd).join("\n"));
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  // readline's interface properties are not in the public type surface, but
  // they are what its own echo/redraw logic is built on, and we need them to
  // repaint the prompt line around a status message.
  const typed = () => (rl as unknown as { line?: string }).line ?? "";
  const cursorAt = () => (rl as unknown as { cursor?: number }).cursor ?? typed().length;
  let asking = false;
  let lastCtrlC = 0;

  /** Print a one-line status without derailing the prompt being edited. */
  const say = (msg: string): void => {
    const dimmed = `${colors.dim}${msg}${colors.reset}`;
    if (asking) {
      const line = typed();
      const back = line.length - cursorAt();
      process.stdout.write(`\r\x1b[2K${dimmed}\r\n${PROMPT}${line}`);
      if (back > 0) process.stdout.write(`\x1b[${back}D`);
    } else {
      process.stdout.write(`${dimmed}\r\n`);
    }
  };

  lineConfirm = (name, args, reason) =>
    new Promise<boolean>((resolve) => {
      say(`approval needed: ${name}${reason ? ` — ${reason}` : ""}`);
      rl.question("allow? [y/N] ", (answer) => {
        resolve(/^y(es)?$/i.test(answer.trim()));
      });
    });

  const pasteFromClipboard = async (): Promise<void> => {
    say("pasting…");
    const raw = await readClipboard();
    if (raw === null) {
      say("clipboard unavailable");
      return;
    }
    const text = normalizeForPrompt(raw);
    if (!text) {
      say("clipboard is empty");
      return;
    }
    rl.write(text);
    say(`pasted ${text.length} chars`);
  };

  // Ctrl+V. Terminals with their own paste binding (Windows Terminal, VS Code,
  // xterm) deliver the text directly and never reach us; the legacy console
  // and others send ^V (0x16), which readline ignores — so watch for it on the
  // raw stream and pull the clipboard ourselves.
  process.stdin.on("data", (buf: Buffer) => {
    if (buf.includes(0x16)) void pasteFromClipboard();
  });

  // Ctrl+C used to fall through to readline's default — no SIGINT listener
  // means "close the interface", and our close handler exits. Now it copies:
  // the typed prompt line, or the last reply when the line is empty; twice in
  // a row exits; during a run it interrupts, as before. The copy is guarded
  // (copyUnlessForeign): terminals hand Ctrl+C to the app whenever no
  // selection is active, so a stray press here used to overwrite whatever
  // the user had copied from elsewhere — their next paste then delivered our
  // reply instead of their own text. Now we keep their clipboard and say so.
  rl.on("SIGINT", () => {
    if (activeAbort) {
      activeAbort.abort();
      lastCtrlC = 0;
      say("interrupting…");
      return;
    }
    const now = Date.now();
    if (now - lastCtrlC < 1500) {
      rl.close();
      return;
    }
    lastCtrlC = now;
    const typedLine = typed().trim();
    const payload = typedLine || lastAssistantText();
    if (!payload) {
      say("nothing to copy yet — ctrl+c again to exit");
      return;
    }
    const what = typedLine ? "your typed line" : "the last reply";
    say(`copying ${what} (${payload.length} chars)…`);
    void copyUnlessForeign(payload).then((res) => {
      if (res.action === "copied") {
        say(`copied ${what} (${res.chars} chars) — ctrl+c again to exit`);
      } else if (res.action === "kept") {
        say(
          `kept the ${res.chars} chars you copied · ctrl+c again to exit` +
            (typedLine ? "" : " · /copy replaces them with the reply"),
        );
      } else {
        say("copy failed — clipboard unavailable");
      }
    });
  });

  const ask = () => {
    asking = true;
    rl.question(PROMPT, async (input) => {
      asking = false;
      const line = input.trim();
      if (!line) return ask();
      try {
        if (await handleCommand(line)) return ask();
        await runPrompt(line);
      } catch (err: any) {
        console.error(`${colors.red}${err?.message ?? String(err)}${colors.reset}`);
      }
      ask();
    });
  };
  rl.on("close", () => {
    process.stdout.write("\n");
    process.exit(0);
  });
  ask();
}

function pendingReasonForAuto(status: AutoStopStatus): NonNullable<PendingTask["reason"]> {
  switch (status) {
    case "aborted":
      return "aborted";
    case "error":
      return "error";
    case "cost_cap":
      return "cost_cap";
    case "cost_unknown":
      return "cost_cap_unavailable";
    default:
      return "max_steps";
  }
}

function printAutoUsage(): void {
  console.log(`Usage: vibecoder auto [options] "<goal>"
Runs the agent unattended: it keeps working across turns until the goal is declared
done (AUTONOMOUS_DONE), a --done-when check passes, or a budget runs out.

Options:
  --done-when <cmd>       completion check run via bash; exit 0 = done. On failure its
                          output is fed back to the agent and the loop continues
  --max-iterations <n>    max model turns (default ${AUTO_DEFAULT_MAX_ITERATIONS}, cap ${AUTO_MAX_ITERATIONS})
  --max-minutes <n>       wall-clock budget in minutes (default ${AUTO_DEFAULT_MAX_MINUTES}; 0 = none)
  --max-steps <n>         per-turn tool-step cap (default: config maxSteps)
  --log <file>            append the run transcript to a file
  --detach                start in the background (default log: <session-dir>/auto/auto-<ts>.log)
  --approve-asks          approve permission-model "ask" requests automatically
                          (default: refused, because no human can be prompted)
  --allow-destructive     set destructive="allow" for this run (rm, force-push, ...)
  --allow-network         set network="allow" for this run (curl, wget, git push, ...)
  --output-format json    print one JSON summary object instead of streaming text
  --help                  this help

Global flags also work: --provider, --model, --cwd, --trace, --no-mcp, --sandbox, --no-network, ...

Exit codes: 0 done/verified · 2 bad arguments · 1 budget exhausted or error · 130 interrupted`);
}

/** Start `vibecoder auto` as a detached background process writing to a log file. */
function detachAuto(rawArgs: string[]): number {
  const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const withoutDetach = rawArgs.filter((a) => a !== "--detach" && a !== "-d");
  // The child's stdout/stderr already go straight into the log file, so strip
  // `--log` from its args — otherwise runAutoCommand would open the same file
  // a second time and every line would be written twice.
  const childArgs: string[] = [];
  let childLogPath: string | null = null;
  for (let i = 0; i < withoutDetach.length; i++) {
    const a = withoutDetach[i];
    if (a === "--log") {
      childLogPath = pathResolve(process.cwd(), withoutDetach[++i] ?? "");
      continue;
    }
    if (a.startsWith("--log=")) {
      childLogPath = pathResolve(process.cwd(), a.slice(6));
      continue;
    }
    childArgs.push(a);
  }
  const root = process.env.VIBECODER_SESSION_DIR || join(homedir(), ".vibecoder");
  const logPath = childLogPath ?? join(root, "auto", `auto-${ts}.log`);
  try {
    mkdirSync(pathDirname(logPath), { recursive: true });
    const fd = openSync(logPath, "a");
    const child = spawn(process.execPath, [process.argv[1], "auto", ...childArgs], {
      detached: true,
      stdio: ["ignore", fd, fd],
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
    });
    closeSync(fd);
    child.unref();
    console.log(`vibecoder auto started in the background (pid ${child.pid ?? "?"})`);
    console.log(`  log:  ${logPath}`);
    console.log(`  stop: ${process.platform === "win32" ? `taskkill /PID ${child.pid} /T /F` : `kill ${child.pid}`}`);
    return 0;
  } catch (err: any) {
    console.error(`vibecoder auto: could not start detached: ${err?.message ?? String(err)}`);
    return 1;
  }
}

/** `vibecoder auto …`: run the autonomous loop from the CLI. Needs init() done. */
async function runAutoCommand(parsed: ParsedAutoArgs): Promise<number> {
  if (!router || !rootConfig) {
    console.error("vibecoder auto: router not initialised");
    return 1;
  }
  const flags = parsed.flags;
  const goal = parsed.goal;
  let logStream: ReturnType<typeof createWriteStream> | null = null;
  if (flags.log) {
    try {
      const logPath = pathResolve(process.cwd(), flags.log);
      mkdirSync(pathDirname(logPath), { recursive: true });
      logStream = createWriteStream(logPath, { flags: "a" });
    } catch (err: any) {
      console.error(`vibecoder auto: cannot open log file ${flags.log}: ${err?.message ?? String(err)}`);
      return 2;
    }
  }
  const out = (s: string) => {
    if (!jsonOutput) process.stdout.write(s);
    logStream?.write(s.replace(/\x1b\[[0-9;]*m/g, ""));
  };
  const line = (s: string) => out(s + "\n");

  sessionId = `auto-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-${Date.now().toString(36)}`;
  setChangeSession(sessionId);
  try {
    const cp = await createCheckpoint({ sessionId: checkpointSessionId(), cwd, label: `auto: ${goal.replace(/\s+/g, " ").slice(0, 40)}` });
    line(`${colors.dim}↺ restore point #${cp.id} before this run${colors.reset}`);
  } catch {
    /* checkpointing is best-effort */
  }
  if (!jsonOutput) {
    line(
      `${colors.cyan}● auto${colors.reset} ${colors.dim}goal: ${goal.slice(0, 160)}${flags.doneWhen ? ` · done when: \`${flags.doneWhen}\`` : ""} · up to ${flags.maxIterations} iteration(s)${flags.maxMinutes > 0 ? ` / ${flags.maxMinutes} min` : ""}${flags.approveAsks ? " · approving asks" : ""}${colors.reset}`,
    );
  }

  const ac = new AbortController();
  activeAbort = ac;
  const onSig = () => {
    line(`\n${colors.yellow}interrupting…${colors.reset}`);
    ac.abort();
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);

  const permCfg = {
    permissions: {
      destructive: permissions.destructive,
      network: permissions.network,
      filesystem: permissions.filesystem,
      exposeSecrets: permissions.exposeSecrets,
      rules: permissions.rules,
    },
  };
  const basePrompt = `${systemPrompt}${contextPrompt(heavyContextAllowance())}${environmentPrompt()}`;
  const cleanStream = createMarkerFilter(out);

  const result = await runAutonomousLoop(
    { config: rootConfig, router, permissions: permCfg, cwd, signal: ac.signal, trace: trace ?? undefined },
    {
      goal,
      doneWhen: flags.doneWhen,
      maxIterations: flags.maxIterations,
      maxMinutes: flags.maxMinutes,
      maxStepsPerTurn: flags.maxStepsPerTurn,
      approveAsks: flags.approveAsks,
      systemPrompt: basePrompt,
      initialMessages: messages,
      compactionSummary: compactionDigest,
      onModelText: (t) => cleanStream.push(t),
      onIterationStart: (i, max) => {
        if (i > 1) line(`\n${colors.dim}── iteration ${i}/${max} ──${colors.reset}`);
      },
      onToolStart: (name, args) => {
        out(`\n${colors.yellow}⚡ ${name}${colors.reset} ${colors.gray}${brief(args)}${colors.reset}\n`);
        const preview = diffPreview(name, args);
        if (preview) out(preview.join("\n") + "\n");
      },
      onToolEnd: (name, resultText) => {
        const firstLine = resultText.split("\n")[0].slice(0, 90);
        out(`${colors.gray}[${name} → ${firstLine}${resultText.includes("\n") ? "…" : ""}]${colors.reset}\n`);
      },
      onTurnEnd: () => {
        cleanStream.flush();
        out("\n");
      },
      onVerify: (v) => {
        const badge = v.passed ? `${colors.green}✓` : `${colors.red}✗`;
        const detail = v.timedOut ? "timed out" : `exit ${v.exitCode ?? "?"}`;
        line(`${badge} completion check \`${v.command}\` — ${detail} (${(v.ms / 1000).toFixed(1)}s)${colors.reset}`);
        if (!v.passed && v.output) for (const l of v.output.split("\n").slice(-8)) line(`  ${colors.gray}${l.slice(0, 160)}${colors.reset}`);
      },
      onNotice: (t) => line(`${colors.dim}${t}${colors.reset}`),
    },
  );
  process.off("SIGINT", onSig);
  process.off("SIGTERM", onSig);
  activeAbort = null;

  messages = result.messages;
  if (result.compactionSummary) compactionDigest = result.compactionSummary;
  const clean = result.status === "done" || result.status === "verified";
  pendingTask = clean ? undefined : { request: goal, reason: pendingReasonForAuto(result.status), toolCalls: result.toolCalls, at: Date.now() };
  recordCost({
    provider: result.provider,
    model: result.model,
    inputTokens: result.usage.promptTokens,
    outputTokens: result.usage.completionTokens,
    reasoningTokens: result.usage.reasoningTokens,
    estimatedCostUsd: result.estimatedCostUsd,
  });
  try {
    const s = currentSession();
    saveSession(s);
    saveLast(s);
  } catch {
    /* session saving is best-effort */
  }

  const secs = (result.durationMs / 1000).toFixed(1);
  const cost = result.estimatedCostUsd === null ? "cost unknown" : `~$${result.estimatedCostUsd.toFixed(4)}`;
  if (jsonOutput) {
    const report = {
      status: result.status,
      reason: result.reason ?? null,
      goal: result.goal,
      doneWhen: result.doneWhen ?? null,
      finalText: result.finalText,
      iterations: result.iterations.map((it) => ({
        iteration: it.iteration,
        outcome: it.outcome,
        finishReason: it.finishReason ?? null,
        cleanText: it.cleanText,
        steps: it.steps,
        toolCalls: it.toolCalls,
        estimatedCostUsd: it.estimatedCostUsd ?? null,
        ms: it.ms,
      })),
      steps: result.steps,
      toolCalls: result.toolCalls,
      usage: result.usage,
      estimatedCostUsd: result.estimatedCostUsd,
      durationMs: result.durationMs,
      provider: result.provider,
      model: result.model,
      failoverTo: result.failoverTo ?? null,
      verifications: result.verifications,
      sessionId,
      error: result.status === "error" ? result.reason ?? "error" : undefined,
    };
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    logStream?.write(`${JSON.stringify({ status: result.status, reason: result.reason ?? null, durationMs: result.durationMs, sessionId })}\n`);
  } else {
    line(
      `\n${clean ? `${colors.green}✓` : `${colors.yellow}■`} auto ${autoStatusText(result.status)}${colors.reset} ${colors.dim}· ${result.iterations.length} iteration(s) · ${result.steps} step(s) · ${result.toolCalls} tool call(s) · ${secs}s · ${cost}${result.reason ? ` · ${result.reason}` : ""}${colors.reset}`,
    );
    line(`${colors.dim}session ${sessionId} saved${flags.log ? ` · log ${flags.log}` : ""}${colors.reset}`);
  }
  logStream?.end();
  if (clean) return 0;
  if (result.status === "aborted") return 130;
  return 1;
}

function printUsage(): void {
  const v = readPackageJson()?.version ?? "dev";
  console.log(`vibecoder v${v} — a free, custom AI coding agent for your terminal`);
  console.log("");
  console.log("Usage:");
  console.log("  vibecoder                    interactive TUI REPL");
  console.log("  vibecoder \"task message\"      one-shot prompt");
  console.log("  vibecoder --prompt \"task\"     one-shot prompt (same as above)");
  console.log("  vibecoder --output-format json --prompt \"task\"   one-shot: print a single JSON result object (reply, provider, model, usage, toolCalls) and no banner");
  console.log("  vibecoder auto [options] \"goal\"   unattended agent loop: keeps working across turns until done/verified or a budget runs out");
  console.log("                               e.g. vibecoder auto --done-when \"npm test\" --max-iterations 8 \"fix the failing tests\"");
  console.log("                               --detach runs in the background with a log file · see `vibecoder auto --help`");
  console.log("  vibecoder setup              generate ~/.vibecoder/config.json (customize it!)");
  console.log("  vibecoder setup --yes        same, without prompts");
  console.log("  vibecoder doctor             check install, config, providers, connectivity");
  console.log("  vibecoder queue [start|status|stop]   run the queue daemon (vibecoder-queue)");
  console.log("  vibecoder mcp            serve this install's tools over MCP stdio (JSON-RPC, for MCP hosts)");
  console.log("");
  console.log("Keys:");
  console.log("  Ctrl+C   copy — the line you typed, or the last reply if it's empty; it never");
  console.log("           replaces text you copied elsewhere (/copy forces it); press twice");
  console.log("           to exit; during a run it interrupts instead");
  console.log("  Ctrl+V   paste the clipboard into the prompt");
  console.log("  Ctrl+U   clear the prompt · Ctrl+D or /exit quits");
  console.log("  Shift+Enter, or a trailing \\ then Enter, starts a new line in the prompt");
  console.log("  !command runs a shell command directly · @path inlines a file (Tab completes)");
  console.log("");
  console.log("Options:");
  console.log("  --provider <name>   pick provider (groq, ollama, openai, anthropic, nvidia…)");
  console.log("  --model <id>        pick model");
  console.log("  --resume [name]     resume last (or named) conversation");
  console.log("  --plan              plan mode: investigate and return a plan without changing anything");
  console.log("  --max-steps <n>     cap the agent loop (default 40)");
  console.log("  --cwd <path>        work from another directory");
  console.log("  --sandbox           restrict file tools + bash to --cwd");
  console.log("  --deny-destructive  block rm/mkfs/force-push/etc. outright");
  console.log("  --ask-destructive   require approval for destructive commands");
  console.log("  --no-network        block curl/wget/ssh and inline network code");
  console.log("  --expose-secrets    pass API-key env vars into child processes");
  console.log("  --trace <file>      append a structured run trace (JSONL) for debugging");
  console.log("  --trace-anon        with --trace: scrub home/cwd paths and secrets (bug reports)");
  console.log("  --trace-replay <f>  print a recorded trace offline and exit (no model needed)");
  console.log("  --no-grep           search with the in-process engine instead of shelling to grep");
  console.log("  --no-plugins        skip local plugin packages (vibecoder.extension, ~/.vibecoder/plugins)");
  console.log("  --no-mcp            skip MCP servers declared in config.mcpServers");
  console.log("  --version, -v       print version");
  console.log("  --help, -h          this help");
  console.log("");
  console.log("Environment:");
  console.log("  VIBECODER_CONFIG     exact config file to use (skips merge); otherwise ~/.vibecoder/config.json overrides defaults");
  console.log("  VIBECODER_SESSION_DIR  where sessions/, changes.jsonl and checkpoints live (default ~/.vibecoder)");
  console.log("  VIBECODER_ENV_FILE   exact .env to read and write; otherwise <cwd>/.env, then ~/.vibecoder/.env");
  console.log("  VIBECODER_MAX_OUTPUT  max chars of shell output per call (default 30000; excess is dropped from the middle)");
  console.log("  VIBECODER_NO_DOTENV=1   disable .env loading");
  console.log("  VIBECODER_NO_PLUGINS=1 / VIBECODER_NO_MCP=1   don't load extensions at startup");
  console.log("  GROQ_API_KEY / NVIDIA_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY");
  console.log("      a real shell variable always wins. Otherwise read from, in order:");
  console.log("      $VIBECODER_ENV_FILE, <cwd>/.env (where `env_set` writes), ~/.vibecoder/.env");
}

/** `vibecoder "some task"` (or `vibecoder --plan "some task"`) is sugar for
 *  `vibecoder --prompt "some task"`: take the first positional argument after
 *  skipping value-taking flags so boolean flags before it don't hide it. */
function detectPromptArg(): string | undefined {
  const promptIdx = process.argv.indexOf("--prompt");
  if (promptIdx !== -1) return process.argv[promptIdx + 1];
  const VALUE_FLAGS = new Set(["--provider", "--model", "--cwd", "--max-steps", "--trace", "--trace-replay", "--prompt", "--resume", "--output-format"]);
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (VALUE_FLAGS.has(a)) {
      const next = process.argv[i + 1];
      if (a === "--resume") {
        if (next && !next.startsWith("-")) i++;
      } else {
        i++;
      }
      continue;
    }
    if (a.startsWith("-") || a === "--") continue;
    return a;
  }
  return undefined;
}

async function main() {
  loadDotEnv();

  const first = process.argv[2];
  if (first === "setup") {
    process.exitCode = await runSetup(process.argv);
    return;
  }
  if (first === "doctor") {
    process.exitCode = await runDoctor();
    return;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    console.log(readPackageJson()?.version ?? "dev");
    return;
  }
  if (first === "--help" || first === "-h" || first === "help") {
    printUsage();
    return;
  }
  if (first === "mcp") {
    // Serve every registered tool over MCP stdio (newline-delimited JSON-RPC),
    // then exit. Handled before init(): no TUI, no model, no session — just
    // the config-driven permission model and the tool registry.
    process.exitCode = await runMcpCli();
    return;
  }
  if (first === "auto") {
    const parsed = parseAutoArgs(process.argv.slice(3));
    if (parsed.flags.help) {
      printAutoUsage();
      return;
    }
    if (parsed.error) {
      console.error(`vibecoder auto: ${parsed.error}`);
      console.error(`usage: vibecoder auto [options] "<goal>"  (see vibecoder auto --help)`);
      process.exitCode = 2;
      return;
    }
    if (parsed.flags.detach) {
      process.exitCode = detachAuto(process.argv.slice(3));
      return;
    }
    const fmtIdx = process.argv.indexOf("--output-format");
    if (fmtIdx !== -1) {
      const fmt = process.argv[fmtIdx + 1];
      if (fmt !== "json" && fmt !== "text") {
        console.error("usage: --output-format <text|json>");
        process.exitCode = 2;
        return;
      }
      jsonOutput = fmt === "json";
    }
    await init();
    process.exitCode = await runAutoCommand(parsed);
    shutdownRuntime();
    return;
  }

  // Offline replay: print a recorded trace and exit. Handled before init() so
  // it needs no config, no connectivity and no model — the whole point of a
  // replayable trace is debugging a run that cannot be re-run.
  const replayIdx = process.argv.indexOf("--trace-replay");
  if (replayIdx !== -1) {
    const file = process.argv[replayIdx + 1];
    if (!file) {
      console.error("usage: vibecoder --trace-replay <file>");
      process.exitCode = 1;
      return;
    }
    try {
      const { lines, summary } = replayTrace(file);
      console.log(`trace ${file}${lines.length ? "" : " (no valid records)"}`);
      for (const l of lines) console.log(`  ${l}`);
      console.log(formatReplaySummary(summary));
    } catch (err) {
      console.error(`cannot replay ${file}: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  const prompt = detectPromptArg();
  // Interactive TUI: paint the welcome first and let the slow startup checks
  // (ollama probe, connectivity, MCP servers) finish behind it.
  const interactiveTui = hasControllingTty() && prompt === undefined;
  await init(interactiveTui);

  const resume = resolveResumeArg(process.argv);
  if (resume.resume) {
    const resumed = resume.name ? loadSession(resume.name) : loadLast();
    if (resumed) {
      if (!applySession(resumed)) {
        console.log(`could not load the saved session${resumed.id ? ` "${resumed.id}"` : ""}`);
      }
    } else {
      console.log(`no previous conversation${resume.name ? ` named "${resume.name}"` : ""} found — use /save to keep one, or /list to browse`);
    }
  }

  const fmtIdx = process.argv.indexOf("--output-format");
  if (fmtIdx !== -1) {
    const fmt = process.argv[fmtIdx + 1];
    if (fmt !== "json" && fmt !== "text") {
      console.error("usage: --output-format <text|json>");
      process.exitCode = 1;
      return;
    }
    jsonOutput = fmt === "json";
  }

  if (prompt) {
    if (jsonOutput) {
      await runPrompt(prompt);
      process.stdout.write(JSON.stringify(lastTurnReport ?? { error: "no turn report" }, null, 2) + "\n");
      shutdownRuntime();
      return;
    }
    mainLine();
    await runPrompt(prompt);
    shutdownRuntime();
    return;
  }

  if (hasControllingTty()) {
    mainTUI();
  } else {
    mainLineInteractive();
  }
}

main().catch((err) => {
  process.stderr.write(`${colors.red}${err?.message ?? err}${colors.reset}\n`);
  process.exit(1);
});
