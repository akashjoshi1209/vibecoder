// Background shell jobs: long-running processes (dev servers, watchers, builds)
// started without blocking a turn, polled for new output, and killed on demand.
import { registerTool, type ToolContext } from "./registry";
import { spawnBackground, type BackgroundProcess } from "./proc";
import {
  auditDecision,
  decide,
  destructiveReason,
  filterEnv,
  networkReason,
  type PermissionDomain,
} from "../permissions";
import { ApprovalRequiredError, approvalSig } from "./approval";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const MAX_JOB_OUTPUT = 200_000;
const MAX_UNREAD = 100_000;

interface BgJob {
  id: string;
  command: string;
  cwd: string;
  startedAt: number;
  proc: BackgroundProcess;
  output: string;
  unread: string;
  truncated: boolean;
  exited: boolean;
  exitCode: number | null;
  killed?: boolean;
  waiters: Array<() => void>;
}

const jobs = new Map<string, BgJob>();
let nextId = 1;

export interface BackgroundExitInfo {
  id: string;
  command: string;
  exitCode: number | null;
  elapsedMs: number;
}

const exitListeners = new Set<(info: BackgroundExitInfo) => void>();

/** Notified when a background job exits on its own (not via bash_kill). The
 *  REPL uses this to surface exits in the scrollback. Returns an unsubscribe. */
export function onBackgroundExit(cb: (info: BackgroundExitInfo) => void): () => void {
  exitListeners.add(cb);
  return () => {
    exitListeners.delete(cb);
  };
}

function wake(job: BgJob): void {
  const ws = job.waiters;
  job.waiters = [];
  for (const w of ws) w();
}

function appendCapped(job: BgJob, chunk: string): void {
  job.output += chunk;
  if (job.output.length > MAX_JOB_OUTPUT) {
    job.output = "…[earlier output truncated]\n" + job.output.slice(job.output.length - MAX_JOB_OUTPUT);
    job.truncated = true;
  }
  job.unread += chunk;
  if (job.unread.length > MAX_UNREAD) {
    job.unread = "…[earlier output truncated]\n" + job.unread.slice(job.unread.length - MAX_UNREAD);
  }
  wake(job);
}

function waitForActivity(job: BgJob, ms: number, signal?: AbortSignal): Promise<void> {
  if (job.unread || job.exited || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      const i = job.waiters.indexOf(finish);
      if (i >= 0) job.waiters.splice(i, 1);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
    job.waiters.push(finish);
  });
}

function statusLine(job: BgJob): string {
  const secs = ((Date.now() - job.startedAt) / 1000).toFixed(1);
  return job.exited
    ? `job ${job.id} exited (code ${job.exitCode}) after ${secs}s`
    : `job ${job.id} running (pid ${job.proc.pid ?? "?"}, ${secs}s)`;
}

function getJob(id: string): BgJob | null {
  return jobs.get(id.trim()) ?? null;
}

/** Kill every background job; called on process exit so no server outlives us. */
export function killAllBackgroundJobs(): void {
  for (const job of jobs.values()) {
    if (!job.exited) job.proc.kill();
  }
}

registerTool({
  definition: {
    type: "function",
    function: {
      name: "bash_background",
      description:
        "Start a long-running shell command in the background (dev server, watcher, build) and return immediately with a job id. Read its output with bash_output and stop it with bash_kill.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command to run in the background" },
          workdir: { type: "string", description: "Working directory (optional)" },
        },
        required: ["command"],
      },
    },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    if (ctx.planPhase) {
      return "BLOCKED IN PLAN MODE: bash_background is disabled while investigating. Describe the command you would run in your PLAN instead.";
    }
    const command = String(args.command ?? "").trim();
    if (!command) return "ERROR: command cannot be empty";
    const permissions = ctx.permissions;
    const cwd = args.workdir ? String(args.workdir) : ctx.cwd;
    const judge = (domain: PermissionDomain, extra: { reason?: string | null; path?: string; interactive?: boolean }) =>
      auditDecision({ ...decide({ domain, perms: permissions, tool: "bash_background", subject: command, ...extra }), tool: "bash_background" });
    const consented =
      ctx.approval?.tool === "bash_background" && ctx.approval.sig === approvalSig("bash_background", args);
    if (permissions) {
      const d1 = judge("shell.destructive", {
        reason: permissions.destructive !== "allow" ? destructiveReason(command) : null,
      });
      if (d1.action === "deny") return `BLOCKED (deny): ${d1.reason}`;
      if (d1.action === "ask" && !consented) {
        throw new ApprovalRequiredError("bash_background", d1.reason ?? "destructive command", args);
      }
      const d2 = judge("shell.network", {
        reason: permissions.network !== "allow" ? networkReason(command) : null,
      });
      if (d2.action === "deny") return `BLOCKED (${permissions.network}): ${d2.reason}`;
      if (permissions.filesystem === "workspace" && args.workdir) {
        const d3 = judge("fs.write", { path: String(args.workdir) });
        if (d3.action === "deny") {
          return `BLOCKED: workdir "${String(args.workdir)}" is outside the allowed workspace (${permissions.workspaceRoot}).`;
        }
      }
    }
    const sandboxEnv: Record<string, string> = {};
    if (permissions?.filesystem === "workspace") {
      try {
        const tmpDir = join(permissions.workspaceRoot, ".vibecoder", "tmp");
        mkdirSync(tmpDir, { recursive: true });
        sandboxEnv.TMP = tmpDir;
        sandboxEnv.TEMP = tmpDir;
        sandboxEnv.TMPDIR = tmpDir;
      } catch {
        /* keep system temp */
      }
    }
    const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const sandboxEntries = Object.entries(sandboxEnv);
    const sandboxExports = sandboxEntries.length
      ? "export " + sandboxEntries.map(([k, v]) => `${k}=${shQuote(v)}`).join(" ") + "; "
      : "";
    const env = {
      ...filterEnv(process.env as Record<string, string | undefined>, permissions),
      NO_COLOR: "1",
      ...sandboxEnv,
    } as Record<string, string>;
    const id = `bg-${nextId++}`;
    const proc = spawnBackground({ cmd: ["bash", "-lc", `${sandboxExports}${command}`], cwd, env });
    const job: BgJob = {
      id,
      command,
      cwd,
      startedAt: Date.now(),
      proc,
      output: "",
      unread: "",
      truncated: false,
      exited: false,
      exitCode: null,
      waiters: [],
    };
    jobs.set(id, job);
    proc.onData((chunk) => appendCapped(job, chunk));
    proc.onExit((code) => {
      const wasKilled = job.killed === true;
      job.exited = true;
      job.exitCode = code;
      wake(job);
      if (wasKilled) return;
      const info: BackgroundExitInfo = {
        id: job.id,
        command: job.command,
        exitCode: code,
        elapsedMs: Date.now() - job.startedAt,
      };
      for (const cb of exitListeners) {
        try {
          cb(info);
        } catch {
          /* a listener error must not break job bookkeeping */
        }
      }
    });
    return `Started ${id} (pid ${proc.pid ?? "?"}): ${command}\nUse bash_output id="${id}" to read output, bash_kill id="${id}" to stop it.`;
  },
});

registerTool({
  definition: {
    type: "function",
    function: {
      name: "bash_output",
      description:
        "Read new output from a background job started with bash_background, optionally waiting for more output. Omit id to list all background jobs.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Background job id (e.g. bg-1). Omit to list jobs." },
          waitMs: { type: "number", description: "Wait up to this many ms for new output or exit (optional, max 30000)" },
        },
        required: [],
      },
    },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const id = args.id === undefined ? "" : String(args.id).trim();
    if (!id) {
      if (!jobs.size) return "(no background jobs)";
      return [...jobs.values()].map((j) => `${statusLine(j)} · ${j.command}`).join("\n");
    }
    const job = getJob(id);
    if (!job) return `ERROR: no background job "${id}". Available: ${[...jobs.keys()].join(", ") || "(none)"}`;
    const waitMs = Math.min(30_000, Math.max(0, Number(args.waitMs ?? 0) || 0));
    if (waitMs > 0 && !job.unread && !job.exited) {
      await waitForActivity(job, waitMs, ctx.signal);
    }
    const out = job.unread;
    job.unread = "";
    const head = statusLine(job);
    if (!out) return `${head}\n(no new output)`;
    return `${head}\n${out.length > 30_000 ? out.slice(out.length - 30_000) + "\n…[output clipped to last 30000 chars]" : out}`;
  },
});

registerTool({
  definition: {
    type: "function",
    function: {
      name: "bash_kill",
      description: "Stop a background job started with bash_background (kills its whole process tree).",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Background job id (e.g. bg-1)" },
        },
        required: ["id"],
      },
    },
  },
  async run(args: Record<string, unknown>): Promise<string> {
    const job = getJob(String(args.id ?? ""));
    if (!job) return `ERROR: no background job "${String(args.id ?? "")}". Available: ${[...jobs.keys()].join(", ") || "(none)"}`;
    if (job.exited) {
      jobs.delete(job.id);
      return `job ${job.id} had already exited (code ${job.exitCode}); removed from the list`;
    }
    job.proc.kill();
    job.killed = true;
    job.exited = true;
    job.exitCode = null;
    wake(job);
    jobs.delete(job.id);
    return `Stopped job ${job.id} (${job.command})`;
  },
});

// Don't let background servers outlive the CLI.
if (typeof process !== "undefined" && typeof process.once === "function") {
  process.once("exit", killAllBackgroundJobs);
}
