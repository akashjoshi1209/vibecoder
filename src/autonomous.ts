// Autonomous mode: keep the agent working toward a goal with nobody in the
// loop. Each iteration is an ordinary runAgent turn; between turns this module
// decides — from control markers the model emits, an optional shell verifier
// that must exit 0, and the iteration/time/cost budgets — whether to stop or
// nudge the model into another turn.
import type { RootConfig } from "./llm/client";
import type { ModelRouter, RouteResult } from "./llm/router";
import { runAgent, type AgentResult } from "./agent/loop";
import type { Message } from "./llm/types";
import { ratesPerMillion } from "./cost";
import { resolvePermissions, type PermissionsConfig } from "./permissions";
import { identityPrompt } from "./self-knowledge";
import { spawnCollect } from "./tools/proc";
import type { RunTrace } from "./trace";

export const AUTONOMOUS_DONE = "AUTONOMOUS_DONE";
export const AUTONOMOUS_CONTINUE = "AUTONOMOUS_CONTINUE";

export const AUTO_DEFAULT_MAX_ITERATIONS = 10;
export const AUTO_MAX_ITERATIONS = 100;
export const AUTO_DEFAULT_MAX_MINUTES = 60;
export const AUTO_VERIFY_TIMEOUT_MS = 120_000;

export const AUTO_SYSTEM_PROMPT = `AUTONOMOUS MODE: You are running unattended. No human will answer questions, confirm decisions, or prompt you between turns. Keep working toward the goal until it is actually finished and verified — do not stop to ask for confirmation; make reasonable decisions yourself and record them in your final summary.

Each reply ends one work turn. After it ends the runner may start you again automatically. At the very end of every reply, include exactly one control marker on its own line:
- ${AUTONOMOUS_CONTINUE}: <the next concrete step> — when the goal is not finished yet and you are stopping this turn anyway. While you still have useful tool calls to make, just make them; the marker is for when a turn has to end before the work is done.
- ${AUTONOMOUS_DONE} — when the goal is fully complete and verified. Before declaring done, check your own work with the tools you have (run the tests or build, re-read the files you changed, exercise the feature) rather than assuming it worked.

Rules:
- Never claim something works without checking it.
- If an action fails, diagnose the cause and change approach instead of repeating the same failed call.
- Stay inside the goal: do not start unrelated refactors or touch things the goal does not need.
- When you finish, give a short honest summary: what changed, how you verified it, and anything still unresolved or blocked. If something cannot be done unattended, declare ${AUTONOMOUS_DONE} and explain the blocker in the summary.`;

export type AutoStopStatus =
  | "done"
  | "verified"
  | "max_iterations"
  | "time_budget"
  | "cost_cap"
  | "cost_unknown"
  | "aborted"
  | "error";

export type AutoIterationOutcome =
  | "done"
  | "verified"
  | "continue"
  | "hit_limit"
  | "plain_stop"
  | "verifier_failed"
  | "cost_cap"
  | "cost_unknown"
  | "aborted"
  | "error";

export interface AutoUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

export interface AutoIteration {
  iteration: number;
  outcome: AutoIterationOutcome;
  finishReason?: string;
  /** Raw model text for the turn (markers included). */
  text: string;
  /** Model text with control markers stripped. */
  cleanText: string;
  steps: number;
  toolCalls: number;
  usage?: AutoUsage;
  estimatedCostUsd?: number | null;
  ms: number;
}

export interface VerifierResult {
  command: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  output: string;
  ms: number;
}

export interface AutoRunResult {
  status: AutoStopStatus;
  reason?: string;
  goal: string;
  doneWhen?: string;
  finalText: string;
  iterations: AutoIteration[];
  steps: number;
  toolCalls: number;
  usage: AutoUsage;
  /** null when any turn's cost could not be estimated. */
  estimatedCostUsd: number | null;
  verifications: Array<VerifierResult & { iteration: number }>;
  /** Full transcript after the run (append to the session on return). */
  messages: Message[];
  compactionSummary?: string;
  provider: string;
  model: string;
  failoverTo?: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
}

export interface AutoRunDeps {
  config: RootConfig;
  router: ModelRouter;
  /** Permission model for tool calls. Defaults to a strict workspace sandbox. */
  permissions?: PermissionsConfig;
  cwd?: string;
  signal?: AbortSignal;
  trace?: RunTrace;
}

export interface AutoRunOptions {
  goal: string;
  /** Shell command that must exit 0 for the goal to count as done. Runs after
   *  every turn that ends naturally or declares done; failure is fed back. */
  doneWhen?: string;
  /** Max model turns before giving up (default 10, clamp 1–100). */
  maxIterations?: number;
  /** Wall-clock budget in minutes; 0 = none (default 60). */
  maxMinutes?: number;
  /** Per-turn step cap (runAgent clamps it to the configured maxSteps). */
  maxStepsPerTurn?: number;
  /** Approve permission-model "ask" requests automatically. Default false:
   *  unattended runs fail closed and refuse them. */
  approveAsks?: boolean;
  verifyTimeoutMs?: number;
  /** Base system prompt (without the autonomous addendum / identity). */
  systemPrompt?: string;
  initialMessages?: Message[];
  compactionSummary?: string;
  onModelText?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onToolStart?: (name: string, args: Record<string, unknown>, iteration: number) => void;
  onToolEnd?: (name: string, out: string, iteration: number) => void;
  onIterationStart?: (iteration: number, maxIterations: number, totalSteps: number, totalToolCalls: number) => void;
  onTurnEnd?: (info: {
    iteration: number;
    finishReason?: string;
    text: string;
    cleanText: string;
    done: boolean;
    next?: string;
    steps: number;
    toolCalls: number;
    usage?: AutoUsage;
    estimatedCostUsd?: number | null;
    ms: number;
  }) => void;
  onVerify?: (info: VerifierResult & { iteration: number }) => void;
  onNotice?: (text: string) => void;
}

export interface AutoFlags {
  doneWhen?: string;
  maxIterations: number;
  maxMinutes: number;
  maxStepsPerTurn?: number;
  log?: string;
  detach: boolean;
  approveAsks: boolean;
  allowDestructive: boolean;
  allowNetwork: boolean;
  help: boolean;
}

export interface ParsedAutoArgs {
  flags: AutoFlags;
  goal: string;
  error?: string;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Split a `/auto …` argument line into argv, honouring single/double quotes. */
export function tokenizeAutoArgs(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        cur += input[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has || cur) {
        out.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
  }
  if (has || cur) out.push(cur);
  return out;
}

const AUTO_GLOBAL_BOOL_FLAGS = new Set([
  "--no-mcp",
  "--no-plugins",
  "--no-grep",
  "--sandbox",
  "--no-network",
  "--deny-destructive",
  "--ask-destructive",
  "--allow-destructive",
  "--expose-secrets",
  "--trace-anon",
]);
const AUTO_GLOBAL_VALUE_FLAGS = new Set(["--provider", "--model", "--cwd", "--trace", "--output-format"]);

/** Parse `vibecoder auto` / `/auto` arguments. Bare words are joined into the goal. */
export function parseAutoArgs(argv: string[]): ParsedAutoArgs {
  const flags: AutoFlags = {
    maxIterations: AUTO_DEFAULT_MAX_ITERATIONS,
    maxMinutes: AUTO_DEFAULT_MAX_MINUTES,
    detach: false,
    approveAsks: false,
    allowDestructive: false,
    allowNetwork: false,
    help: false,
  };
  const goalParts: string[] = [];
  const fail = (error: string): ParsedAutoArgs => ({ flags, goal: "", error });
  let flagsDone = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flagsDone) {
      goalParts.push(a);
      continue;
    }
    if (a === "--") {
      flagsDone = true;
      continue;
    }
    if (a === "--help" || a === "-h") {
      flags.help = true;
      continue;
    }
    if (a === "--detach" || a === "-d") {
      flags.detach = true;
      continue;
    }
    if (a === "--approve-asks") {
      flags.approveAsks = true;
      continue;
    }
    if (a === "--allow-destructive") {
      flags.allowDestructive = true;
      continue;
    }
    if (a === "--allow-network") {
      flags.allowNetwork = true;
      continue;
    }
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq !== -1 ? a.slice(0, eq) : a;
    const inline = a.startsWith("--") && eq !== -1 ? a.slice(eq + 1) : undefined;
    if (name === "--done-when" || name === "--max-iterations" || name === "--max-minutes" || name === "--max-steps" || name === "--log") {
      const val = inline !== undefined ? inline : argv[++i];
      if (val === undefined) return fail(`${name} needs a value`);
      if (name === "--done-when") {
        if (!val.trim()) return fail("--done-when needs a command");
        flags.doneWhen = val;
      } else if (name === "--log") {
        if (!val.trim()) return fail("--log needs a file path");
        flags.log = val;
      } else if (name === "--max-iterations") {
        if (!/^\d+$/.test(val.trim()) || Number(val) < 1) return fail("--max-iterations expects a whole number >= 1");
        flags.maxIterations = Math.min(AUTO_MAX_ITERATIONS, Number(val));
      } else if (name === "--max-minutes") {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 0) return fail("--max-minutes expects a number >= 0 (0 = no limit)");
        flags.maxMinutes = n;
      } else if (name === "--max-steps") {
        if (!/^\d+$/.test(val.trim()) || Number(val) < 1) return fail("--max-steps expects a whole number >= 1");
        flags.maxStepsPerTurn = Number(val);
      }
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      // Global CLI flags (handled by init()/main()) ride along in the same argv.
      if (AUTO_GLOBAL_BOOL_FLAGS.has(name) && inline === undefined) continue;
      if (AUTO_GLOBAL_VALUE_FLAGS.has(name)) {
        if (inline === undefined) i++;
        continue;
      }
      return fail(`unknown option ${a}`);
    }
    goalParts.push(a);
  }
  const goal = goalParts.join(" ").trim();
  if (!flags.help && !goal) return { flags, goal, error: "no goal given" };
  return { flags, goal };
}

/**
 * Pull the control markers out of a reply: `AUTONOMOUS_DONE` and
 * `AUTONOMOUS_CONTINUE: <next step>` (the latter is returned without its
 * marker and wins over DONE if a confused model emits both). `clean` is the
 * text with marker lines / fragments removed.
 */
export function parseAutoMarkers(text: string): { done: boolean; next?: string; clean: string } {
  let done = false;
  let next: string | undefined;
  const kept: string[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    let line = raw;
    const cont = /AUTONOMOUS_CONTINUE\b[ \t]*:?[ \t]*(.*)$/.exec(line);
    if (cont) {
      const rest = cont[1].replace(/[*_`]+/g, "").trim();
      if (rest) next = next ? `${next}; ${rest}` : rest;
      line = line.slice(0, cont.index);
    }
    if (line.includes(AUTONOMOUS_DONE)) {
      done = true;
      line = line.replace(/AUTONOMOUS_DONE/g, "");
    }
    if (line !== raw) {
      line = line.replace(/[\s*_`>]+$/, "");
      if (!line.trim() || /^[\s*_`>-]*$/.test(line)) continue;
    }
    kept.push(line);
  }
  const clean = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { done, next, clean };
}

/**
 * Streaming counterpart of parseAutoMarkers: wraps an `emit` sink so control
 * markers are never displayed while the model streams. A marker and anything
 * after it on that line (the `CONTINUE` step text, decoration like `**`) are
 * held back until it is clear whether the trailing text is a marker; `flush()`
 * releases any held partial text at the end of a turn.
 */
export function createMarkerFilter(emit: (text: string) => void): { push(text: string): void; flush(): void } {
  const MARKERS = [AUTONOMOUS_DONE, AUTONOMOUS_CONTINUE];
  const DECO = "*_`>";
  const TRIM = " \t" + DECO;
  let buf = "";
  let dropping = false; // inside a marker line: drop until the newline
  let lineHasText = false; // something visible was already shown on the current output line

  const drain = (final: boolean): void => {
    let outText = "";
    const append = (s: string): void => {
      if (!s) return;
      outText += s;
      const nl = s.lastIndexOf("\n");
      if (nl !== -1) lineHasText = s.slice(nl + 1).trim() !== "";
      else if (s.trim() !== "") lineHasText = true;
    };
    for (;;) {
      if (dropping) {
        const nl = buf.indexOf("\n");
        if (nl === -1) {
          buf = "";
          if (final) dropping = false;
          break;
        }
        dropping = false;
        buf = buf.slice(nl + 1);
        continue;
      }
      let hit = -1;
      let hitLen = 0;
      for (const m of MARKERS) {
        const idx = buf.indexOf(m);
        if (idx !== -1 && (hit === -1 || idx < hit)) {
          hit = idx;
          hitLen = m.length;
        }
      }
      if (hit !== -1) {
        let keep = hit;
        while (keep > 0 && TRIM.includes(buf[keep - 1])) keep--;
        append(buf.slice(0, keep));
        // Text shared the marker's line (in this or an earlier chunk): terminate
        // it so the next line doesn't glue on.
        if (lineHasText) append("\n");
        buf = buf.slice(hit + hitLen);
        dropping = true;
        continue;
      }
      let hold = buf.length;
      if (!final) {
        const maxK = Math.min(buf.length, Math.max(...MARKERS.map((m) => m.length)) - 1);
        for (let k = maxK; k >= 1; k--) {
          if (MARKERS.some((m) => m.startsWith(buf.slice(buf.length - k)))) {
            hold = buf.length - k;
            break;
          }
        }
        if (hold < buf.length) {
          while (hold > 0 && TRIM.includes(buf[hold - 1])) hold--;
        } else {
          while (hold > 0 && DECO.includes(buf[hold - 1])) hold--;
        }
      }
      append(buf.slice(0, hold));
      buf = buf.slice(hold);
      break;
    }
    if (outText) emit(outText);
  };

  return {
    push(text: string) {
      if (!text) return;
      buf += text;
      drain(false);
    },
    flush() {
      drain(true);
    },
  };
}

/** Run a completion-check command through the shell. Exit 0 = goal satisfied. */
export async function runVerifier(
  command: string,
  cwd: string,
  timeoutMs = AUTO_VERIFY_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<VerifierResult> {
  const startedAt = Date.now();
  try {
    const r = await spawnCollect({ cmd: ["bash", "-lc", command], cwd, timeoutMs, signal });
    const raw = [r.stdout, r.stderr].filter((s) => s && s.trim()).join("\n").trim();
    const output = raw.length > 4000 ? "…" + raw.slice(-4000) : raw;
    const aborted = !!r.aborted && !r.timedOut;
    const passed = !r.timedOut && !r.aborted && r.exitCode === 0;
    return { command, passed, exitCode: r.exitCode ?? null, timedOut: !!r.timedOut, aborted, output, ms: Date.now() - startedAt };
  } catch (err: any) {
    return {
      command,
      passed: false,
      exitCode: null,
      timedOut: false,
      aborted: !!signal?.aborted,
      output: `could not start completion check: ${err?.message ?? String(err)}`,
      ms: Date.now() - startedAt,
    };
  }
}

function verifierFeedback(v: VerifierResult): string {
  const how = v.timedOut
    ? `timed out after ${v.ms}ms`
    : v.exitCode === null
      ? "could not be run"
      : `exited with code ${v.exitCode}`;
  const body = v.output.trim() ? `\n\nOutput (tail):\n${v.output}` : "\n(no output)";
  return `Completion check failed: \`${v.command}\` ${how}.${body}`;
}

export function autoStatusText(status: AutoStopStatus): string {
  switch (status) {
    case "done":
      return "goal declared done";
    case "verified":
      return "completion check passed";
    case "max_iterations":
      return "stopped: iteration budget reached";
    case "time_budget":
      return "stopped: time budget reached";
    case "cost_cap":
      return "stopped: spend cap reached";
    case "cost_unknown":
      return "stopped: spend cap cannot be verified";
    case "aborted":
      return "interrupted";
    case "error":
      return "ended on an error";
  }
}

function emptyUsage(): AutoUsage {
  return { promptTokens: 0, completionTokens: 0, reasoningTokens: 0 };
}

/**
 * Run the autonomous loop until the goal is done/verified or a budget stops
 * it. Never throws for provider/tool failures — they become an `error` (or
 * `aborted`) result so callers can persist what happened.
 */
export async function runAutonomousLoop(deps: AutoRunDeps, opts: AutoRunOptions): Promise<AutoRunResult> {
  const config = deps.config;
  const cwd = deps.cwd ?? process.cwd();
  const startedAt = Date.now();
  const maxIterations = clampInt(opts.maxIterations, 1, AUTO_MAX_ITERATIONS, AUTO_DEFAULT_MAX_ITERATIONS);
  const maxMinutes = opts.maxMinutes ?? AUTO_DEFAULT_MAX_MINUTES;
  const deadline = maxMinutes > 0 ? startedAt + maxMinutes * 60_000 : Infinity;
  const verifyTimeoutMs = opts.verifyTimeoutMs ?? AUTO_VERIFY_TIMEOUT_MS;
  const spendCap =
    typeof config.maxCostUsd === "number" && Number.isFinite(config.maxCostUsd) && config.maxCostUsd >= 0
      ? config.maxCostUsd
      : undefined;
  const cfgTurnMs =
    typeof config.maxTurnTimeMs === "number" && Number.isFinite(config.maxTurnTimeMs) && config.maxTurnTimeMs > 0
      ? Math.floor(config.maxTurnTimeMs)
      : undefined;
  const permCfg: PermissionsConfig = deps.permissions ?? { permissions: { filesystem: "workspace", exposeSecrets: false } };

  const messages: Message[] = [...(opts.initialMessages ?? []), { role: "user", content: opts.goal }];
  const iterations: AutoIteration[] = [];
  const verifications: Array<VerifierResult & { iteration: number }> = [];
  const usage = emptyUsage();
  let finalText = "";
  let compactionSummary = opts.compactionSummary;
  let costUsd = 0;
  let costUnknown = false;
  let steps = 0;
  let toolCalls = 0;
  let status: AutoStopStatus | null = null;
  let reason: string | undefined;
  let nudge: string | undefined;
  let plainStopNudges = 0;
  let limitStreak = 0;
  let failoverTo: string | undefined;
  let route: RouteResult | undefined;

  const build = (): AutoRunResult => ({
    status: status ?? "max_iterations",
    reason,
    goal: opts.goal,
    doneWhen: opts.doneWhen,
    finalText,
    iterations,
    steps,
    toolCalls,
    usage: { ...usage },
    estimatedCostUsd: costUnknown ? null : Number(costUsd.toFixed(6)),
    verifications,
    messages,
    compactionSummary,
    provider: route?.providerName ?? "",
    model: route?.model ?? "",
    failoverTo,
    startedAt,
    endedAt: Date.now(),
    durationMs: Date.now() - startedAt,
  });

  if (deps.signal?.aborted) {
    status = "aborted";
    return build();
  }
  try {
    route = await deps.router.resolve(opts.goal, "heavy");
  } catch (err: any) {
    status = "error";
    reason = err?.message ?? String(err);
    return build();
  }
  const activeRoute = route;
  // Sides already tried (or known exhausted) during this auto run; fallbackSide
  // excludes them all so successive iterations walk on to the next candidate.
  const failoverTried: Array<{ providerName: string; model: string }> = [
    { providerName: activeRoute.providerName, model: activeRoute.model },
  ];

  const basePrompt = opts.systemPrompt ?? config.systemPrompt ?? "You are Vibecoder.";
  const doneWhenNote = opts.doneWhen
    ? `\n\nA completion check command is run after each of your turns that declares ${AUTONOMOUS_DONE} or ends naturally: \`${opts.doneWhen}\`. The goal only counts as done when that command exits 0. If it fails, you are started again with its output and must fix the real cause.`
    : "";
  const sysPrompt = `${basePrompt}\n\n${AUTO_SYSTEM_PROMPT}${doneWhenNote}\n\n${identityPrompt(activeRoute.providerName, activeRoute.model)}`;

  for (let i = 1; i <= maxIterations; i++) {
    if (deps.signal?.aborted) {
      status = "aborted";
      break;
    }
    if (Date.now() >= deadline) {
      status = "time_budget";
      reason = `time budget exhausted (${maxMinutes} min)`;
      break;
    }
    let remainingCap: number | undefined;
    if (spendCap !== undefined) {
      remainingCap = spendCap - costUsd;
      if (remainingCap <= 0) {
        status = "cost_cap";
        reason = `spend cap reached ($${spendCap.toFixed(2)})`;
        break;
      }
    }
    if (nudge) {
      messages.push({ role: "user", content: nudge });
      nudge = undefined;
    }
    opts.onIterationStart?.(i, maxIterations, steps, toolCalls);

    const wallLeft = Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : undefined;
    const turnLimitMs = wallLeft !== undefined && cfgTurnMs !== undefined ? Math.min(wallLeft, cfgTurnMs) : (wallLeft ?? cfgTurnMs);
    const turnStartedAt = Date.now();
    let result: AgentResult;
    try {
      result = await runAgent(
        {
          provider: activeRoute.provider.streamChat.bind(activeRoute.provider),
          systemPrompt: sysPrompt,
          model: activeRoute.model,
          initialMessages: messages,
          toolCtx: {
            cwd,
            signal: deps.signal,
            permissions: resolvePermissions(permCfg, cwd),
            diagnostics: config.diagnostics,
            trace: deps.trace,
          },
          signal: deps.signal,
          chatOptions: { temperature: config.temperature ?? 0.7, max_tokens: config.maxTokens },
          maxInputTokens: activeRoute.maxInputTokens,
          maxInputTokensPerMinute: activeRoute.maxInputTokensPerMinute,
          maxCostUsd: remainingCap,
          costRates: ratesPerMillion(activeRoute.providerName, activeRoute.model),
          onProviderFailover: async () => {
            const fb = deps.router.fallbackSide(failoverTried);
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
          compactionSummary,
          trace: deps.trace,
        },
        {
          maxSteps: opts.maxStepsPerTurn,
          maxTurnTimeMs: turnLimitMs,
          onModelText: (t) => opts.onModelText?.(t),
          onReasoning: (t) => opts.onReasoning?.(t),
          onToolStart: (name, args) => opts.onToolStart?.(name, args, i),
          onToolEnd: (name, out) => opts.onToolEnd?.(name, out, i),
          onCompact: (info) => opts.onNotice?.(`(compacted ${info.foldedMessages} older message(s) into a summary)`),
          confirmTool: async (name, _args, askReason) => {
            if (!askReason) return true;
            if (opts.approveAsks) return true;
            // Unattended: nothing can prompt a human, so an "ask" is a refusal.
            opts.onNotice?.(`  [[auto policy]] refused ${name}: ${askReason} (pass --approve-asks to allow)`);
            return false;
          },
        },
      );
    } catch (err: any) {
      const aborted = !!deps.signal?.aborted;
      status = aborted ? "aborted" : "error";
      reason = aborted ? undefined : err?.message ?? String(err);
      iterations.push({
        iteration: i,
        outcome: aborted ? "aborted" : "error",
        steps: 0,
        toolCalls: 0,
        text: "",
        cleanText: "",
        ms: Date.now() - turnStartedAt,
      });
      break;
    }

    const rawText = result.finalText ?? "";
    const markers = parseAutoMarkers(rawText);
    const turnMs = Date.now() - turnStartedAt;
    steps += result.steps;
    toolCalls += result.toolCalls;
    if (result.usage) {
      usage.promptTokens += result.usage.promptTokens ?? 0;
      usage.completionTokens += result.usage.completionTokens ?? 0;
      usage.reasoningTokens += result.usage.reasoningTokens ?? 0;
    }
    if (typeof result.estimatedCostUsd === "number") costUsd += result.estimatedCostUsd;
    else if (result.estimatedCostUsd === null) costUnknown = true;
    if (result.compactionSummary) compactionSummary = result.compactionSummary;
    if (result.failoverTo) failoverTo = result.failoverTo;
    if (markers.clean) finalText = markers.clean;
    messages.push({ role: "assistant", content: rawText.trim() ? rawText : "(no reply)" });
    opts.onTurnEnd?.({
      iteration: i,
      finishReason: result.finishReason,
      text: rawText,
      cleanText: markers.clean,
      done: markers.done,
      next: markers.next,
      steps: result.steps,
      toolCalls: result.toolCalls,
      usage: result.usage,
      estimatedCostUsd: result.estimatedCostUsd,
      ms: turnMs,
    });
    const rec = (outcome: AutoIterationOutcome): AutoIteration => ({
      iteration: i,
      outcome,
      finishReason: result.finishReason,
      text: rawText,
      cleanText: markers.clean,
      steps: result.steps,
      toolCalls: result.toolCalls,
      usage: result.usage,
      estimatedCostUsd: result.estimatedCostUsd,
      ms: turnMs,
    });

    const finishReason = result.finishReason ?? "stop";
    if (result.aborted || finishReason === "aborted") {
      iterations.push(rec("aborted"));
      status = "aborted";
      break;
    }
    if (finishReason === "cost_cap" || result.costCapHit) {
      iterations.push(rec("cost_cap"));
      status = "cost_cap";
      reason = `spend cap reached ($${(result.costCapHit?.limitUsd ?? spendCap ?? 0).toFixed(2)})`;
      break;
    }
    if (finishReason === "cost_cap_unavailable" || result.costCapUnavailable) {
      iterations.push(rec("cost_unknown"));
      status = "cost_unknown";
      reason = "maxCostUsd is set but pricing or usage is unknown, so the cap cannot be enforced";
      break;
    }
    if (finishReason === "error") {
      iterations.push(rec("error"));
      status = "error";
      reason = rawText.trim() || "turn ended with an error";
      break;
    }

    const hitLimit = finishReason === "max_steps" || finishReason === "timeout";
    if (hitLimit && !markers.done) {
      plainStopNudges = 0;
      limitStreak++;
      iterations.push(rec("hit_limit"));
      const what = finishReason === "timeout" ? "time limit" : "step limit";
      opts.onNotice?.(`↻ iteration ${i} hit the per-turn ${what} — continuing`);
      const wallLeftNow = Number.isFinite(deadline) ? deadline - Date.now() : Infinity;
      if (i < maxIterations && wallLeftNow > 0) {
        // A model that keeps burning whole turns on tool calls without ever
        // replying needs a harder nudge than "continue where you left off".
        nudge =
          limitStreak >= 2
            ? `Your last ${limitStreak} turns each ended at the per-turn ${what} without producing a final reply. On this turn, do not call any tools on your first step: reply with your summary and end it with ${AUTONOMOUS_DONE} (or say plainly what is still missing and why).`
            : `Your previous turn stopped at the per-turn ${what} before the goal was finished. Everything done so far is already saved. If the goal is complete, do not call any more tools — reply with a short summary and end it with ${AUTONOMOUS_DONE}. Otherwise continue exactly where you left off, and end your reply with ${AUTONOMOUS_DONE} once it is fully done and verified.`;
        continue;
      }
      status = finishReason === "timeout" ? "time_budget" : "max_iterations";
      reason =
        finishReason === "timeout"
          ? maxMinutes > 0
            ? `time budget exhausted (${maxMinutes} min)`
            : "per-turn time limit exhausted"
          : `iteration budget (${maxIterations}) reached before the goal was declared done`;
      break;
    }

    if (markers.next !== undefined) {
      plainStopNudges = 0;
      limitStreak = 0;
      iterations.push(rec("continue"));
      opts.onNotice?.(`→ next: ${markers.next}`);
      if (i < maxIterations) {
        nudge = `Your next step: ${markers.next}\nContinue toward the goal. When it is fully done and verified, end your reply with ${AUTONOMOUS_DONE}.`;
        continue;
      }
      status = "max_iterations";
      reason = `iteration budget (${maxIterations}) reached while the agent was still continuing`;
      break;
    }

    const declaresDone = markers.done;
    limitStreak = 0;
    // Any turn that ended naturally (or declared done) is checked objectively
    // when a verifier exists; a limit-hit turn was handled above.
    if (opts.doneWhen) {
      const cmd = opts.doneWhen;
      const v = await runVerifier(cmd, cwd, verifyTimeoutMs, deps.signal);
      const record = { iteration: i, ...v };
      verifications.push(record);
      opts.onVerify?.(record);
      if (v.passed) {
        iterations.push(rec("verified"));
        status = "verified";
        opts.onNotice?.(`✓ completion check passed: ${cmd}`);
        break;
      }
      if (v.aborted || deps.signal?.aborted) {
        iterations.push(rec("aborted"));
        status = "aborted";
        break;
      }
      plainStopNudges = 0;
      iterations.push(rec("verifier_failed"));
      opts.onNotice?.(`✗ completion check failed: ${cmd}`);
      if (i < maxIterations) {
        nudge = `${verifierFeedback(v)}\n\nThe completion check still fails, so the goal is not done yet. Keep working on the real cause; when the check passes, end your reply with ${AUTONOMOUS_DONE}.`;
        continue;
      }
      status = "max_iterations";
      reason = "completion check was still failing when the iteration budget ran out";
      break;
    }

    if (declaresDone) {
      iterations.push(rec("done"));
      status = "done";
      opts.onNotice?.(`✓ iteration ${i} declared the goal done`);
      break;
    }

    // Natural stop with no control marker and no completion check.
    if (plainStopNudges === 0 || result.toolCalls > 0) {
      plainStopNudges++;
      iterations.push(rec("plain_stop"));
      opts.onNotice?.(`… iteration ${i} stopped without a marker — asking it to confirm or continue`);
      if (i < maxIterations) {
        nudge = `You stopped without a control marker. If the goal is fully done, reply with a short summary and end it with ${AUTONOMOUS_DONE}. If it is not done, keep working — and if you stop again before finishing, end with ${AUTONOMOUS_CONTINUE}: <the next concrete step>.`;
        continue;
      }
      status = "done";
      reason = "the model stopped naturally; no iteration was left to confirm with a marker";
      break;
    }
    iterations.push(rec("plain_stop"));
    status = "done";
    reason = "the model stopped naturally and repeated the stop after a confirmation nudge";
    opts.onNotice?.(`✓ iteration ${i} confirmed the stop — treating the goal as done`);
    break;
  }

  if (status === null) {
    status = "max_iterations";
    reason ??= `iteration budget (${maxIterations}) reached before the goal was declared done`;
  }
  return build();
}
