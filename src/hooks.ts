// Hooks let modules and users inject behavior at key points in the agent
// lifecycle. Two kinds share this module:
//
//  - in-process hooks (registerHook) for code inside vibecoder; errors are
//    logged and never abort a run.
//  - config-driven shell hooks (hooks.beforePrompt / beforeTool / afterTool /
//    afterStep / onFinish in config.json): commands run with `bash -lc` and get
//    the event as VIBECODER_* env vars. For the two gating events
//    (beforePrompt, beforeTool) exit code 2 blocks the turn/tool and the hook's
//    output is handed back as the reason; anything else is advisory.
import { spawnCollect } from "./tools/proc";
import { filterEnv } from "./permissions";

export type HookContext = {
  cwd: string;
  messages: unknown[];
  toolCtx: Record<string, unknown>;
};

export type HookLifecycle =
  | { kind: "beforePrompt";    context: HookContext; userInput: string }
  | { kind: "beforeTool";      context: HookContext; toolName: string; toolArgs: Record<string, unknown> }
  | { kind: "afterTool";       context: HookContext; toolName: string; toolArgs: Record<string, unknown>; toolResult: string }
  | { kind: "afterStep";       context: HookContext; stepIndex: number; toolCallCount: number; maxSteps: number; accumulatedText: string }
  | { kind: "onFinish";        context: HookContext; finishReason: string; finalText: string; toolCallCount: number };

export type HookKind = HookLifecycle["kind"];

export type HookFn = (event: HookLifecycle) => void | Promise<void>;

export interface ShellHookConfig {
  /** Shell command run with `bash -lc`. Exit 2 blocks on beforePrompt/beforeTool. */
  command: string;
  /** Regex the tool name must match (beforeTool / afterTool only). Omit = all tools. */
  matcher?: string;
  timeoutMs?: number;
}

export interface HooksConfig {
  beforePrompt?: ShellHookConfig[];
  beforeTool?: ShellHookConfig[];
  afterTool?: ShellHookConfig[];
  afterStep?: ShellHookConfig[];
  onFinish?: ShellHookConfig[];
}

export interface HookOutcome {
  blocked: boolean;
  reason?: string;
}

const HOOK_KINDS: HookKind[] = ["beforePrompt", "beforeTool", "afterTool", "afterStep", "onFinish"];
const GATING = new Set<HookKind>(["beforePrompt", "beforeTool"]);

const hooks: HookFn[] = [];
let shellHooks: Partial<Record<HookKind, ShellHookConfig[]>> = {};

export function registerHook(fn: HookFn): void {
  hooks.push(fn);
}

/** Replace the config-driven shell hooks (called at startup and on /reload-config). */
export function configureHooks(cfg?: HooksConfig | null): void {
  const next: Partial<Record<HookKind, ShellHookConfig[]>> = {};
  for (const kind of HOOK_KINDS) {
    const list = cfg?.[kind];
    if (!Array.isArray(list)) continue;
    const valid = list.filter(
      (h): h is ShellHookConfig => !!h && typeof h.command === "string" && h.command.trim().length > 0,
    );
    if (valid.length) next[kind] = valid;
  }
  shellHooks = next;
}

function clip(s: string, max = 8000): string {
  return s.length > max ? s.slice(0, max) + "…(truncated)" : s;
}

function hookMatches(h: ShellHookConfig, event: HookLifecycle): boolean {
  if (!h.matcher) return true;
  if (event.kind !== "beforeTool" && event.kind !== "afterTool") return true;
  try {
    return new RegExp(h.matcher).test(event.toolName);
  } catch {
    // A malformed matcher must not silently widen or crash: treat as no match.
    return false;
  }
}

function hookEnv(event: HookLifecycle): Record<string, string> {
  const env: Record<string, string> = {
    ...filterEnv(process.env, undefined),
    NO_COLOR: "1",
    VIBECODER_HOOK_EVENT: event.kind,
    VIBECODER_HOOK_CWD: event.context.cwd,
  };
  if (event.kind === "beforePrompt") env.VIBECODER_HOOK_PROMPT = clip(event.userInput);
  if (event.kind === "beforeTool" || event.kind === "afterTool") {
    env.VIBECODER_HOOK_TOOL = event.toolName;
    env.VIBECODER_TOOL_NAME = event.toolName;
    try {
      env.VIBECODER_HOOK_ARGS = clip(JSON.stringify(event.toolArgs ?? {}));
    } catch {
      env.VIBECODER_HOOK_ARGS = "{}";
    }
  }
  if (event.kind === "afterTool") env.VIBECODER_HOOK_RESULT = clip(event.toolResult ?? "");
  if (event.kind === "afterStep") {
    env.VIBECODER_HOOK_STEP = String(event.stepIndex);
    env.VIBECODER_HOOK_TEXT = clip(event.accumulatedText ?? "");
  }
  if (event.kind === "onFinish") {
    env.VIBECODER_HOOK_REASON = event.finishReason;
    env.VIBECODER_HOOK_TEXT = clip(event.finalText ?? "");
  }
  return env;
}

async function runShellHook(h: ShellHookConfig, event: HookLifecycle): Promise<HookOutcome> {
  const timeoutMs = Math.min(300_000, Math.max(1_000, h.timeoutMs ?? 60_000));
  const res = await spawnCollect({
    cmd: ["bash", "-lc", h.command],
    cwd: event.context.cwd,
    env: hookEnv(event),
    timeoutMs,
  });
  const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
  if (res.exitCode === 2 && GATING.has(event.kind)) {
    return { blocked: true, reason: output || `blocked by ${event.kind} hook: ${h.command}` };
  }
  if (res.exitCode !== 0) {
    const why = res.timedOut ? `timed out after ${timeoutMs}ms` : `exited ${res.exitCode}`;
    process.stderr.write(`[vibecoder:hook ${event.kind}] ${h.command} ${why}${output ? `: ${clip(output, 500)}` : ""}\n`);
  }
  return { blocked: false };
}

export async function runHooks(event: HookLifecycle): Promise<HookOutcome> {
  // HookFn may be sync or async, so wrap in Promise.resolve before catching:
  // calling .catch() directly on a void return threw TypeError.
  await Promise.all(
    hooks.map((fn) =>
      Promise.resolve(fn(event)).catch((err: unknown) => {
        // Hook errors are logged but don't abort the agent — a misbehaving hook
        // shouldn't break the whole run.
        process.stderr.write(`[vibecoder:hook error] ${err}\n`);
      }),
    ),
  );
  const list = (shellHooks[event.kind] ?? []).filter((h) => hookMatches(h, event));
  for (const h of list) {
    let outcome: HookOutcome;
    try {
      outcome = await runShellHook(h, event);
    } catch (err: unknown) {
      // Spawn failure (no bash, etc.): log and do not block — a broken hook
      // environment must not make every turn or tool call impossible.
      process.stderr.write(`[vibecoder:hook ${event.kind}] ${err}\n`);
      continue;
    }
    if (outcome.blocked) return outcome;
  }
  return { blocked: false };
}

export function clearHooks(): void {
  hooks.length = 0;
  shellHooks = {};
}
