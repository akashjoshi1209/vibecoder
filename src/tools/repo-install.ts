// repo_install: clone a repository into the workspace and install what it
// needs to run.
//
// This module was reconstructed from repo-install.test.ts (untracked, and the
// only survivor of the original file) after the working copy was lost on the
// source machine before the 2026-10-13 transfer — see the note on commit
// f45c664. The pure functions below are pinned by that test file; the tool
// registration is rebuilt from how repl.ts/queue-runner.ts import this module
// (side effect: register "repo_install") and the conventions in git.ts/bash.ts.
//
// Two platform facts shape the execution path:
//   - Node refuses to spawn .cmd/.bat shims directly (CVE-2024-27980 → EINVAL),
//     so npm on Windows goes through `cmd /s /c` with the classic doubled-quote
//     operand and windowsVerbatimArguments. proc.ts documents the same need.
//   - bun's child_process does not enforce that guard, but the wrapper works
//     in both runtimes, so one path serves node and bun.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { registerTool, type ToolContext } from "./registry";
import { resolveCommand, spawnCollect } from "./proc";
import { resolve } from "./fs-utils";
import { ApprovalRequiredError, approvalSig } from "./approval";
import { auditDecision, decide, destructiveReason, type PermissionDomain } from "../permissions";
import { recordNote } from "../changelog";
import { childEnv } from "./child-env";

// ── pure: input normalization ─────────────────────────────────────────────────

/** Parsed repo input, or the reason it could not be parsed. */
export type RepoInput = { url: string; name: string } | { error: string };

const GITHUB_SHORTHAND = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/;
const SCP_STYLE = /^([^@/\s]+)@([^:/\s]+):(.+)$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

function finish(url: string): RepoInput {
  // One trailing-slash strip and one .git suffix — "repo.git/" must come out
  // as "repo.git", not "repo.git.git".
  const trimmed = url.replace(/\/+$/, "");
  const withGit = /\.git$/i.test(trimmed) ? trimmed : `${trimmed}.git`;
  const pathPart = withGit.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").replace(/^\/+/, "");
  const last = pathPart.split("/").filter(Boolean).pop() ?? "";
  const name = last.replace(/\.git$/i, "");
  if (!name || name === ".git") {
    return { error: `Repository URL "${url}" has no repository segment — expected something like https://host/owner/repo` };
  }
  return { url: withGit, name };
}

/**
 * Turn what the model (or a human) wrote into a clone URL + folder name.
 *
 * Accepted: GitHub shorthand (`owner/repo`), any scheme'd URL (https/ssh/git),
 * and scp-style SSH (`git@host:owner/repo.git`, mapped to https). Rejected with
 * guidance rather than guessed at: a bare word or a scheme-less host/path pair
 * has too many readings to pick one silently.
 */
export function normalizeRepoInput(raw: string): RepoInput {
  const input = String(raw ?? "").trim();
  const guidance =
    `Could not parse "${input}". Use GitHub shorthand owner/repo (e.g. expressjs/express), ` +
    `or a full URL: https://host/owner/repo.git or git@host:owner/repo.git`;
  if (!input) return { error: `Empty repo input. Use GitHub shorthand owner/repo or a full URL.` };
  if (URL_SCHEME.test(input)) return finish(input);
  const scp = input.match(SCP_STYLE);
  if (scp) return finish(`https://${scp[2]}/${scp[3]}`);
  const short = input.match(GITHUB_SHORTHAND);
  if (short) return finish(`https://github.com/${short[1]}/${short[2]}`);
  return { error: guidance };
}

// ── pure: project-type detection ──────────────────────────────────────────────

export type RecipeKind = "node" | "python" | "rust" | "go" | "unknown";

/** How to install a detected project and how to start it afterwards. */
export interface Recipe {
  kind: RecipeKind;
  /** First command of the install (null when nothing is known to install). */
  installCmd: string[] | null;
  /** Human label for the full install procedure, steps beyond installCmd included. */
  installLabel?: string;
  /** Commands run in order, in the project dir, after installCmd succeeds. */
  afterInstall?: string[][];
  /** How to start the project once installed (npm-phrased, whatever the lockfile). */
  runHint?: string;
}

function readJson(file: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    // A malformed package.json still makes this a node project — it just
    // degrades to "install, no scripts known".
    return null;
  }
}

/**
 * Inspect a directory and say how to install it. Reads only; never runs
 * anything — the clone/install tool is the caller.
 */
export function detectRecipe(dir: string): Recipe {
  const has = (f: string) => existsSync(join(dir, f));

  if (has("package.json")) {
    const pkg = readJson(join(dir, "package.json")) ?? {};
    // Lockfile wins over habit: a bun.lock means the project installed with
    // bun, and running npm against it would rewrite the lockfile.
    let installCmd: string[];
    if (has("bun.lock") || has("bun.lockb")) installCmd = ["bun", "install"];
    else if (has("pnpm-lock.yaml")) installCmd = ["pnpm", "install"];
    else if (has("yarn.lock")) installCmd = ["yarn", "install"];
    else if (process.platform === "win32") {
      // npm.cmd must be spawned by path: bare "npm" is not spawnable on
      // Windows (ENOENT without a shell, EINVAL with the .cmd guard).
      installCmd = [join(process.env.NODE_PATH?.trim() || "C:\\Program Files\\nodejs", "npm.cmd"), "install"];
    } else installCmd = ["npm", "install"];

    const scripts: Record<string, string> =
      pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
    // start beats dev; anything else (test, lint, build) is not how you run a
    // project, so a library with no start/dev gets no hint rather than a lie.
    const scriptName = "start" in scripts ? "start" : "dev" in scripts ? "dev" : undefined;
    const runHint = scriptName === "start" ? "npm start" : scriptName ? `npm run ${scriptName}` : undefined;
    return { kind: "node", installCmd, runHint };
  }

  if (has("requirements.txt") || has("pyproject.toml")) {
    const venvPy =
      process.platform === "win32"
        ? pathResolve(dir, ".venv", "Scripts", "python.exe")
        : pathResolve(dir, ".venv", "bin", "python");
    const pip = has("requirements.txt")
      ? [venvPy, "-m", "pip", "install", "-r", join(dir, "requirements.txt")]
      : [venvPy, "-m", "pip", "install", "-e", dir];
    return {
      kind: "python",
      installCmd: ["python", "-m", "venv", ".venv"],
      installLabel: has("requirements.txt")
        ? "python -m venv .venv && pip install -r requirements.txt"
        : "python -m venv .venv && pip install -e .",
      afterInstall: [pip],
    };
  }

  if (has("Cargo.toml")) {
    return { kind: "rust", installCmd: ["cargo", "build"], installLabel: "cargo build", runHint: "cargo run" };
  }
  if (has("go.mod")) {
    return { kind: "go", installCmd: ["go", "build", "./..."], installLabel: "go build ./...", runHint: "go run ." };
  }
  return { kind: "unknown", installCmd: null };
}

// ── execution helpers ─────────────────────────────────────────────────────────

const CLONE_TIMEOUT = 600_000;
const INSTALL_TIMEOUT = 900_000;
const MAX_TIMEOUT = 1_800_000;

/** Quote one argument for a cmd.exe command line (only when it must be quoted). */
function cmdQuote(arg: string): string {
  return /[ \t"]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

/**
 * Spawn argv on the current platform.
 *
 * On Windows a .cmd/.bat shim cannot be spawned directly (Node's
 * CVE-2024-27980 guard throws EINVAL), so it goes through `cmd /d /s /c` with
 * the doubled-quote operand pattern — cmd keeps >2 quotes by stripping only
 * the outermost pair, which is what preserves the quoted path with spaces.
 */
function runCmd(cmd: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }) {
  const resolved = resolveCommand(cmd[0]);
  const rest = cmd.slice(1);
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    // Note the space after the closing quote: `""path"install` is an unknown
    // command to cmd.exe, `""path" install` is a quoted program plus arg.
    // cmd strips the outermost pair (>2 quotes → keep the inner ones), so the
    // spaced path stays quoted and the args follow.
    const operand = `""${resolved}" ${rest.map(cmdQuote).join(" ")}"`;
    return spawnCollect({
      cmd: [process.env.comspec || "cmd.exe", "/d", "/s", "/c", operand],
      windowsVerbatimArguments: true,
      ...opts,
    });
  }
  return spawnCollect({ cmd: [resolved, ...rest], ...opts });
}

/** Keep both ends of long output: the head has the command's plan, the tail
 *  has the error. Losing either is what made failures undiagnosable. */
function clip(text: string, maxLines = 60): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  if (lines.length <= maxLines) return text;
  const half = Math.floor(maxLines / 2);
  return [...lines.slice(0, half), `...[${lines.length - maxLines} lines omitted]`, ...lines.slice(-half)].join("\n");
}

/** Best-effort removal of what a failed clone left behind (see call site). */
function cleanupPartialClone(target: string, existedBefore: boolean): void {
  try {
    if (!existedBefore) {
      rmSync(target, { recursive: true, force: true });
      return;
    }
    for (const entry of readdirSync(target)) {
      rmSync(join(target, entry), { recursive: true, force: true });
    }
  } catch {
    // The ERROR reported to the model matters more than perfect cleanup; a
    // leftover partial dir is refused as "non-empty" on the next attempt,
    // which is annoying but never destructive.
  }
}

/** Detail line for a failed step — callers prefix it so the result starts with
 *  "ERROR: " as the tool contract requires (the trace reads that prefix). */
function failure(step: string, res: { exitCode: number; timedOut: boolean; aborted: boolean; stdout: string; stderr: string }, timeoutMs: number): string {
  const out = clip([res.stdout, res.stderr].filter(Boolean).join("\n"));
  if (res.timedOut) return `${step} timed out after ${Math.round(timeoutMs / 1000)}s.\n${out}`;
  if (res.aborted) return `${step} was interrupted.\n${out}`;
  return `${step} failed (exit ${res.exitCode}).\n${out || "(no output)"}`;
}

// ── the tool ──────────────────────────────────────────────────────────────────

/**
 * Clone + install in one call. Writes only into a *new* directory (or an empty
 * one): an existing non-empty target is an error, never a merge, so the tool
 * can never overwrite work in progress — the failure mode that loses files.
 */
registerTool({
  definition: {
    type: "function",
    function: {
      name: "repo_install",
      description:
        "Clone a repository into the workspace and install its dependencies. Accepts GitHub shorthand (owner/repo), an https URL, or git@host:owner/repo. Detects the project type (node, python, rust, go) and runs its installer (bun/npm install, venv + pip, cargo build, go build), then reports how to run it. Refuses to write into an existing non-empty directory. Pass dir to choose the target (default: the repo's name).",
      parameters: {
        type: "object",
        properties: {
          repo: {
            type: "string",
            description: "Repository: owner/repo, https://host/owner/repo.git, or git@host:owner/repo.git",
          },
          dir: {
            type: "string",
            description: "Target directory, relative to the workspace (default: repo name). Must not exist or must be empty.",
          },
          dest: { type: "string", description: "Alias for dir" },
          branch: { type: "string", description: "Branch or tag to clone (optional; default: the remote's HEAD)" },
          install: { type: "boolean", description: "Run dependency installation after cloning (default true)" },
          timeout: {
            type: "number",
            description: "Per-step timeout in ms (clone and install each; default 600000 clone / 900000 install, max 1800000)",
          },
        },
        required: ["repo"],
      },
    },
  },
  cost: { typicalMs: 60_000, expensive: true },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const judge = (domain: PermissionDomain, extra: { reason?: string | null; path?: string }) =>
      auditDecision({ ...decide({ domain, perms: ctx.permissions, ...extra }), tool: "repo_install" });
    const consented =
      ctx.approval?.tool === "repo_install" && ctx.approval.sig === approvalSig("repo_install", args);

    if (ctx.planPhase) {
      const d = judge("plan.exec", { reason: "repo_install clones a repository and runs its installer" });
      if (d.action === "deny") {
        return `BLOCKED IN PLAN MODE (read-only): repo_install changes the workspace (clone + dependency install) and is disabled while investigating. Record the repo and target directory in your PLAN instead; the human approves before anything is fetched or written.`;
      }
    }

    const parsed = normalizeRepoInput(String(args.repo ?? ""));
    if ("error" in parsed) return `ERROR: ${parsed.error}`;
    const { url, name } = parsed;

    const dirArg = String(args.dir ?? args.dest ?? "").trim();
    const target = resolve(dirArg || name, ctx);
    const branch = String(args.branch ?? "").trim();
    if (branch && (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes(".."))) {
      return `ERROR: invalid branch "${branch}". Use letters, digits, . _ / and - only.`;
    }
    const wantInstall = args.install !== false;
    // 0 means "use the step defaults"; only an explicit value is clamped, or
    // Math.max(1000, 0) would silently turn the default into one second.
    const rawTimeout = Number(args.timeout ?? 0) || 0;
    const timeout = rawTimeout > 0 ? Math.min(MAX_TIMEOUT, Math.max(1_000, rawTimeout)) : 0;
    const cloneTimeout = timeout || CLONE_TIMEOUT;
    const installTimeout = timeout || INSTALL_TIMEOUT;

    // Permission checks, in the order bash.ts applies them: plan (above),
    // then scope, network, destructive — each through decide() so the audit
    // ring can answer "why did this run/refuse".
    const fsDecision = judge("fs.write", { path: target });
    if (fsDecision.action === "deny") {
      return `BLOCKED: target "${target}" is outside the allowed workspace (${ctx.permissions?.workspaceRoot}). Choose a directory inside the workspace.`;
    }
    const netDecision = judge("network.tool", {
      reason: ctx.permissions && ctx.permissions.network !== "allow" ? `git clone ${url}` : null,
    });
    if (netDecision.action === "deny") {
      return `BLOCKED (${ctx.permissions?.network}): cloning ${url} contacts a remote host. Set permissions.network to "allow" to permit it.`;
    }

    // Existing target: an error, never a merge. This is the whole reason the
    // tool can be pointed at a workspace without a "will it overwrite?" audit.
    const existedBefore = existsSync(target);
    if (existedBefore) {
      let entries: string[] = [];
      try {
        entries = readdirSync(target);
      } catch {
        /* unreadable — fall through to the error below */
      }
      if (entries.length > 0) {
        return `ERROR: "${target}" already exists and is not empty (${entries.length} item(s)). Refusing to write into it — pass a different dir, or remove it first if it is disposable.`;
      }
    }

    // The classifier sees the commands this tool will actually run, so an
    // "ask" under destructive=ask behaves exactly as the equivalent shell
    // command would: throw for approval, re-run once consented. The install
    // half is represented by its canonical command; the concrete recipe is
    // only knowable after the clone.
    const planned = [`git clone ${url} ${target}`, wantInstall ? "npm install" : ""]
      .filter(Boolean)
      .join(" && ");
    const destDecision = judge("shell.destructive", {
      reason: ctx.permissions && ctx.permissions.destructive !== "allow" ? destructiveReason(planned) : null,
    });
    if (destDecision.action === "deny") return `BLOCKED (deny): ${destDecision.reason}`;
    if (destDecision.action === "ask" && !consented) {
      throw new ApprovalRequiredError("repo_install", destDecision.reason ?? "clone and dependency install", args);
    }

    const env: Record<string, string> = {
      ...childEnv(ctx, { NO_COLOR: "1" }),
      // Never sit on an auth prompt: a private or typo'd repo must fail fast
      // instead of hanging until the timeout.
      GIT_TERMINAL_PROMPT: "0",
    } as Record<string, string>;

    const cloneCmd = ["git", "clone"];
    if (branch) cloneCmd.push("-b", branch);
    cloneCmd.push("--", url, target);

    const cloneRes = await runCmd(cloneCmd, { cwd: ctx.cwd, env, timeoutMs: cloneTimeout, signal: ctx.signal });
    if (cloneRes.exitCode !== 0) {
      // A clone we killed (timeout/abort) or that died midway leaves a partial
      // tree; the next call would then refuse the "non-empty" target. Remove
      // only what the failed clone could have created: the directory either
      // did not exist, or was empty when we started.
      cleanupPartialClone(target, existedBefore);
      return `ERROR: ${failure(`git clone ${url}`, cloneRes, cloneTimeout)}`;
    }

    const lines: string[] = [`Cloned ${url} -> ${target}${branch ? ` (branch ${branch})` : ""}`];
    recordNote("repo_install", `cloned ${url} -> ${target}`);

    const recipe = detectRecipe(target);
    lines.push(`detected: ${recipe.kind}${recipe.installLabel ? ` — ${recipe.installLabel}` : recipe.installCmd ? ` — ${recipe.installCmd.join(" ")}` : ""}`);

    if (!wantInstall) {
      lines.push("install: skipped (install=false)");
    } else if (!recipe.installCmd) {
      lines.push("install: nothing detected (no package.json / requirements.txt / Cargo.toml / go.mod)");
    } else {
      const steps = [recipe.installCmd, ...(recipe.afterInstall ?? [])];
      let failedStep: { label: string; res: Awaited<ReturnType<typeof runCmd>>; ms: number } | null = null;
      for (const step of steps) {
        const startedAt = Date.now();
        const res = await runCmd(step, { cwd: target, env, timeoutMs: installTimeout, signal: ctx.signal });
        if (res.exitCode !== 0) {
          failedStep = { label: step.join(" "), res, ms: Date.now() - startedAt };
          break;
        }
      }
      if (failedStep) {
        // Contract: a failure starts with "ERROR: ", with the successful
        // clone kept as context underneath — the clone is real, only the
        // install failed, and the model needs both facts.
        return `ERROR: cloned ${url} -> ${target}, but ${failure(
          `install step \`${failedStep.label}\` (after ${(failedStep.ms / 1000).toFixed(1)}s)`,
          failedStep.res,
          installTimeout,
        )}`;
      }
      lines.push(`install: ok (${recipe.installLabel ?? recipe.installCmd.join(" ")})`);
    }

    if (recipe.runHint) lines.push(`next: cd ${dirArg || name} && ${recipe.runHint}`);
    return lines.join("\n");
  },
});
