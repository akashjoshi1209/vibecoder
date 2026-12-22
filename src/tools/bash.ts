import { registerTool, type ToolContext } from "./registry";
import { spawnCollect } from "./proc";
import {
  auditDecision,
  decide,
  destructiveReason,
  filterEnv,
  networkReason,
  parseCommands,
  type PermissionDomain,
  type Permissions,
} from "../permissions";
import { ApprovalRequiredError, approvalSig } from "./approval";
import { numberSetting } from "../runtime";
import { mkdirSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";

/**
 * Hard cap on how much command output comes back to the model.
 *
 * Overridable because the right value depends entirely on the task: a monorepo
 * `tsc` run or a full test suite needs far more than a one-line `git status`,
 * and 30k silently amputated the interesting part. Env var first (per-run),
 * then config.json (persistent), then this default.
 */
function resolveMaxOutput(): number {
  const fromEnv = Number(process.env.VIBECODER_MAX_OUTPUT);
  if (Number.isFinite(fromEnv) && fromEnv >= 2000) return Math.floor(fromEnv);
  return numberSetting("maxToolOutputChars", 30_000, 2000);
}

/**
 * Trim long output while keeping BOTH ends.
 *
 * The previous version kept only the tail, on the reasoning that errors and exit
 * codes live at the end. That is true and it is not sufficient: the head of a
 * `tsc` or `bun test` run is where the first error and the failing file list
 * are, while the tail is just "12 passed, 88 failed". Dropping the head left the
 * model with a summary and no diagnosis, and it had no way to ask for the rest.
 *
 * So we keep a head slice (first errors, file lists) and a longer tail (the
 * summary), and say exactly how much was dropped from the middle so the model
 * knows to re-run with a narrower filter rather than concluding the output was
 * short.
 */
export function capOutput(output: string, max: number): string {
  if (output.length <= max) return output;
  // 30/70 head/tail: the head carries the first failure, the tail the summary.
  const headLen = Math.max(2000, Math.floor(max * 0.3));
  const tailLen = Math.max(2000, max - headLen - 160);
  const head = output.slice(0, headLen);
  const tail = output.slice(output.length - tailLen);
  const dropped = output.length - headLen - tailLen;
  return (
    `${head}\n` +
    `[... ${dropped} characters omitted from the middle — this output was ${output.length} chars, ` +
    `the cap is ${max}. Raise it with VIBECODER_MAX_OUTPUT=<n> or config.json maxToolOutputChars, ` +
    `or re-run narrowed to what you need. ...]\n` +
    `${tail}`
  );
}

/** Commands that mutate state, independent of permissions.destructive. Plan mode
 *  is a read-only *investigation* phase, so these are refused outright even when
 *  destructive === "allow". Keyed on the parsed argv, not a raw regex, so
 *  `$(rm -rf x)`, `sh -c "rm -rf x"` and newline-separated commands are caught. */
const PLAN_MODE_BANNED: Record<string, string> = {
  rm: "file/directory-destroying command",
  rmdir: "directory removal",
  del: "file removal (del)",
  erase: "file removal (erase)",
  rd: "directory removal (rd)",
  shred: "secure file overwrite",
  mv: "moving/overwriting files",
  dd: "low-level data copying (dd)",
  mkfs: "filesystem creation",
  truncate: "file truncation",
  fdisk: "partition manipulation",
  parted: "partition manipulation",
  npm: "package manager",
  pnpm: "package manager",
  yarn: "package manager",
  bun: "runtime/package manager",
  deno: "runtime/package manager",
  pip: "pip install/remove",
  pip3: "pip install/remove",
  apt: "system package manager",
  "apt-get": "system package manager",
  dnf: "system package manager",
  yum: "system package manager",
  zypper: "system package manager",
  brew: "system package manager",
  cargo: "language package manager",
  go: "language package manager",
  kill: "process termination",
  pkill: "process termination",
  killall: "process termination",
  taskkill: "process termination",
  systemctl: "process/system control",
  service: "process/system control",
  reboot: "process/system control",
  shutdown: "process/system control",
  halt: "process/system control",
  poweroff: "process/system control",
  sudo: "sudo",
  doas: "privilege escalation",
  git: "git state mutation",
  gh: "GitHub CLI mutation",
  // Interpreters and shells can execute arbitrary code, so allowing them in
  // plan mode would make the read-only phase advisory rather than enforced.
  sh: "shell script execution",
  bash: "shell script execution",
  zsh: "shell script execution",
  ksh: "shell script execution",
  dash: "shell script execution",
  fish: "shell script execution",
  python: "script execution",
  python3: "script execution",
  py: "script execution",
  node: "script execution",
  powershell: "script execution",
  pwsh: "script execution",
  cmd: "command script execution",
};

const PLAN_MODE_GIT_ALLOWED = new Set([
  "status", "log", "diff", "show", "branch", "remote", "tag", "blame",
  "rev-parse", "ls-files", "describe", "shortlog", "config", "stash",
]);

/** git subcommands that are read-only even in plan mode. `git` itself is banned,
 *  so this is an allowlist of exceptions rather than a denylist. */
const PLAN_MODE_GIT_READONLY = new Set([
  "status", "log", "diff", "show", "blame", "rev-parse", "ls-files", "describe",
]);

const PLAN_READONLY_COMMANDS = new Set([
  "pwd", "ls", "dir", "cat", "head", "tail", "grep", "rg", "find",
  "sed", "wc", "sort", "uniq", "cut", "tr", "basename", "dirname",
  "realpath", "readlink", "stat", "file", "which", "where", "type",
  "uname", "id", "whoami", "df", "du", "diff", "cmp", "test", "[",
  "echo", "printf", "git",
]);

/** The most reliable signal that a `find` invocation is destructive. Checking
 *  argv directly avoids relying on the raw-text regex, which missed nested
 *  forms. */
function findIsDestructive(argv: string[]): boolean {
  for (const a of argv) {
    if (a === "-delete" || a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir") return true;
  }
  return false;
}

/**
 * Where a command line redirects output: the target of `> file`, `>> file`
 * and `2> file`. An fd duplication like `2>&1` writes nowhere — its "target"
 * starts with `&`, which the capture excludes — so it drops out for free.
 */
export function redirectTargets(command: string): string[] {
  const out = new Set<string>();
  for (const cmd of parseCommands(command)) {
    // `\|?` after the arrows covers bash's `>|` clobber override, which writes
    // exactly like `>`; without it the target was never seen by the allowlist.
    const re = />{1,2}\|?\s*"?([^\s"';|&]+)"?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd.raw))) out.add(m[1]);
  }
  return [...out];
}

/** Scratch targets that write nowhere interesting — /dev/null and friends, the
 *  OS temp dirs. Checked against BOTH the raw target (bash resolves `/dev/null`
 *  itself; path.resolve would turn it into `<cwd>\dev\null` on Windows) and the
 *  resolved absolute path (for `C:\Windows\Temp\x`). */
export function isSandboxScratch(p: string): boolean {
  const n = p
    .replace(/\\/g, "/")
    .toLowerCase()
    .replace(/^([a-z]):/, "/$1"); // C:/x → /c/x (colon dropped)
  return (
    n === "/dev/null" ||
    n === "/dev/stdout" ||
    n.startsWith("/tmp/") ||
    n.startsWith("/var/tmp/") ||
    n.startsWith("/c/windows/temp/")
  );
}

function planBannedReason(command: string): string | null {
  for (const cmd of parseCommands(command)) {
    const name = (cmd.argv[0] ?? "").toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
    // `find` is not in the ban table (plain `find .` is inspection), so its
    // deleting/exec flags are the signal. Checked before the table lookup.
    if (name === "find") {
      if (findIsDestructive(cmd.argv)) return "find deleting or executing on matches";
      continue;
    }
    const why = PLAN_MODE_BANNED[name];
    if (!why) continue;
    if (name === "git") {
      const sub = (cmd.argv[1] ?? "").toLowerCase();
      if (PLAN_MODE_GIT_READONLY.has(sub)) continue;
      // `git branch`/`git remote`/`git tag` are read-only without a mutating
      // flag, which is the common inspection case.
      if ((sub === "branch" || sub === "remote" || sub === "tag") &&
          !cmd.argv.slice(2).some((a) => /^-/.test(a) && !/^(--list|-l|-v|-a|--get|get)$/i.test(a))) {
        continue;
      }
      if (sub === "stash" && (cmd.argv[2] ?? "") === "list") continue;
      if (sub === "config" && (cmd.argv[2] ?? "") === "--get") continue;
      return `git ${sub || "state mutation"}`;
    }
    if (name === "mv") {
      // Moving a file inside the workspace is still a write; keep it banned.
      return why;
    }
    return why;
  }
  for (const cmd of parseCommands(command)) {
    const name = (cmd.argv[0] ?? "").toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
    if (!PLAN_READONLY_COMMANDS.has(name)) {
      return `command "${name || "(empty)"}" is not in the plan-mode read-only allowlist`;
    }
    if (name === "sed" && cmd.argv.slice(1).some((a) => /^--in-place(?:=|$)|^-i(?:$|[^a-z])/i.test(a))) {
      return "sed in-place mode writes files";
    }
    if (name === "sort" && cmd.argv.slice(1).some((a) => a === "-o" || /^-o.+/.test(a) || a === "--output" || a.startsWith("--output="))) {
      return "sort output option writes a file";
    }
  }
  // Output redirection and tee write files, so they are refused in plan mode
  // unless every target is a scratch sink. fd duplications (`2>&1`, `>&2`) write
  // nowhere: strip them before checking for a redirect operator so they are not
  // mistaken for a file write (or for a dangling one).
  const targets = redirectTargets(command);
  if (targets.some((t) => t !== "/dev/null" && t !== "NUL" && !t.startsWith("/tmp/") && !t.startsWith("/var/tmp/"))) {
    return "output redirection writes a file";
  }
  for (const cmd of parseCommands(command)) {
    const stripped = cmd.raw.replace(/\d*>&(?:\d+|-)/g, "");
    if (targets.length === 0 && /(^|[^0-9<>])>{1,2}\|?|\d>>?\|?/.test(stripped)) {
      return "output redirection writes a file";
    }
    if ((cmd.argv[0] ?? "").toLowerCase() === "tee") return "tee writes to a file";
  }
  return null;
}

/** Back-compat alias: the plan-mode refusal reason for a command. */
export function bannedReason(command: string): string | null {
  return planBannedReason(command);
}

/** Filenames that hold live credentials and must not be dumped through bash. */
const SECRET_FILE = /(^|[\s"'=/\\])\.env(\.[A-Za-z0-9_-]+)?($|[\s"';|&])/;

/** True when any argv token of any parsed command names a dotenv file.
 *
 *  Matching on argv tokens rather than the raw string matters: quoted paths
 *  (`cat "./.env"`) and prefixed paths (`cat ../.env`, `cat /abs/.env`) all
 *  arrive as single tokens, and a raw-text scan would miss quoting and could
 *  false-positive on a filename like `environment`. */
function secretFileInvolved(command: string): string | null {
  for (const cmd of parseCommands(command)) {
    for (const tok of cmd.argv) {
      if (SECRET_FILE.test(tok)) return tok.replace(/["']/g, "");
    }
  }
  return null;
}

registerTool({
  definition: {
    type: "function",
    function: {
      name: "bash",
      description:
        "Run a shell command. Use for executing commands, running scripts, git, package managers, etc. Returns stdout+stderr. Set workdir via the workdir param instead of 'cd X && ...'.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command to run" },
          workdir: { type: "string", description: "Working directory to run in (optional)" },
          timeout: { type: "number", description: "Timeout in milliseconds (optional, default 120000)" },
        },
        required: ["command"],
      },
    },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const permissions = ctx.permissions;
    const command = String(args.command ?? "");
    const cwd = args.workdir ? String(args.workdir) : ctx.cwd;
    // Every check below runs through decide(): one evaluator, one audit ring,
    // so a refusal can always be traced to a domain and a rule.
    const judge = (
      domain: PermissionDomain,
      extra: { reason?: string | null; path?: string; interactive?: boolean },
    ) => auditDecision({ ...decide({ domain, perms: permissions, tool: "bash", subject: command, ...extra }), tool: "bash" });

    // Did the human just say yes to THIS exact call? The loop records a
    // one-shot consent marker on ctx after confirmTool approves and clears it
    // when the call returns; the "ask" checks below pass through it. Without
    // that, an approved command would re-ask on its own re-run (the check is a
    // pure function of the command) and land in "no approver attached".
    const consented =
      ctx.approval?.tool === "bash" && ctx.approval.sig === approvalSig("bash", args);

    if (ctx.planPhase) {
      const d = judge("plan.exec", { reason: planBannedReason(command) });
      if (d.action === "deny")
        return `BLOCKED IN PLAN MODE (read-only): ${d.reason}. Use read-only commands (ls, grep, cat, git status/diff/log) to investigate, and describe any changes you would make in your PLAN instead.`;
    }

    // ── secret-file reads ──────────────────────────────────────────────────────
    // A dotenv holds live credentials. `cat .env` is the obvious way to lift
    // one, and env_get exists precisely so the agent never has to do that.
    const secret = secretFileInvolved(command);
    if (secret) {
      const d = judge("env.secret", { reason: `dotenv read (${secret})` });
      if (d.action === "deny") {
        return `BLOCKED: refusing to read ${secret} through bash — it holds live credentials. Use env_get("<KEY>") to read a single value (it masks), or run with --expose-secrets if you truly need the raw file.`;
      }
    }

    // ── permission checks ──────────────────────────────────────────────────────
    if (permissions) {
      // 1. Destructive command check.
      //
      // "deny" returns a refusal. "ask" throws ApprovalRequiredError so the
      // agent loop can prompt a human and re-run on approval — previously this
      // returned the string "PENDING ... awaiting approval" as the tool result,
      // so nothing ever prompted and the model just saw a soft denial it would
      // try to route around.
      const d1 = judge("shell.destructive", {
        reason: permissions.destructive !== "allow" ? destructiveReason(command) : null,
      });
      if (d1.action === "deny") return `BLOCKED (deny): ${d1.reason}`;
      if (d1.action === "ask" && !consented) {
        throw new ApprovalRequiredError("bash", d1.reason ?? "destructive command", args);
      }

      // 2. Network command check. network has no "ask" state, so this is
      //    allow-or-refuse only.
      const d2 = judge("shell.network", {
        reason: permissions.network !== "allow" ? networkReason(command) : null,
      });
      if (d2.action === "deny") return `BLOCKED (${permissions.network}): ${d2.reason}`;

      // 3. Filesystem scope check (when workdir is set, check it's within workspace)
      if (permissions.filesystem === "workspace" && args.workdir) {
        const workdir = String(args.workdir);
        const d3 = judge("fs.write", { path: workdir });
        if (d3.action === "deny") {
          return `BLOCKED: workdir "${workdir}" is outside the allowed workspace (${permissions.workspaceRoot}). Use a path within the workspace.`;
        }
      }

      // 4. Sandbox write-allowlist: in workspace-scope mode the command's
      //    redirections must write inside the workspace (the sandbox scratch
      //    dir, .vibecoder/tmp, lives there too). A target outside → ask, so
      //    the human can approve this one command ("unless approved"). When
      //    no prompter is attached, invokeWithApproval turns the ask into an
      //    explicit "needs approval" refusal — never a silent run.
      if (permissions.filesystem === "workspace") {
        for (const target of redirectTargets(command)) {
          const abs = pathResolve(cwd, target);
          if (isSandboxScratch(target) || isSandboxScratch(abs)) continue;
          const d4 = judge("sandbox.write", {
            path: abs,
            interactive: true,
            reason: `command redirection targets ${target}`,
          });
          if (d4.action === "ask" && !consented) {
            throw new ApprovalRequiredError(
              "bash",
              `the command writes outside the workspace (redirect target "${target}")`,
              args,
            );
          }
          if (d4.action === "deny") {
            return `BLOCKED (sandbox): redirect target "${target}" is outside the allowed workspace (${permissions.workspaceRoot}). Sandbox mode writes only inside the workspace — scratch goes in ${permissions.workspaceRoot}/.vibecoder/tmp.`;
          }
        }
      }
    }
    // ──────────────────────────────────────────────────────────────────────────────

    const parsedTimeout = Number(args.timeout ?? 120000);
    const timeout = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 120000;

    // Sandbox temp: point TMP/TEMP/TMPDIR at <workspace>/.vibecoder/tmp so a
    // tool that writes "nowhere in particular" writes somewhere inspectable
    // (and inside the write-allowlist) instead of the OS temp dir.
    const sandboxEnv: Record<string, string> = {};
    if (permissions?.filesystem === "workspace") {
      try {
        const tmpDir = join(permissions.workspaceRoot, ".vibecoder", "tmp");
        mkdirSync(tmpDir, { recursive: true });
        sandboxEnv.TMP = tmpDir;
        sandboxEnv.TEMP = tmpDir;
        sandboxEnv.TMPDIR = tmpDir;
      } catch {
        // Scratch dir not creatable — keep the system temp; the redirect
        // allowlist above still applies.
      }
    }

    // Profile-safe: a login shell runs /etc/profile AFTER inheriting our env,
    // and Git for Windows' profile rewrites TMP/TEMP/TMPDIR to /tmp
    // unconditionally — so export them inside the -lc string too, where they
    // execute after the profile and win. Windows-native children (node, …) then
    // write temp files into the workspace scratch dir, inside the allowlist.
    const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const sandboxEntries = Object.entries(sandboxEnv);
    const sandboxExports = sandboxEntries.length
      ? "export " + sandboxEntries.map(([k, v]) => `${k}=${shQuote(v)}`).join(" ") + "; "
      : "";
    const shellArg = `${sandboxExports}${command}`;

    let res;
    try {
      res = await spawnCollect({
        cmd: ["bash", "-lc", shellArg],
        cwd,
        // Withhold API-key-shaped vars unless explicitly opted in, so
        // `printenv GROQ_API_KEY` inside bash cannot exfiltrate them.
        env: {
          ...filterEnv(process.env as Record<string, string | undefined>, permissions),
          NO_COLOR: "1",
          ...sandboxEnv,
        } as Record<string, string>,
        timeoutMs: timeout,
        maxOutputBytes: Math.min(8_000_000, Math.max(256_000, resolveMaxOutput() * 4)),
        signal: ctx.signal,
      });
    } catch (err: unknown) {
      const msg = err && typeof err === "object" && "message" in err ? String((err as Record<string, unknown>).message) : String(err);
      return `ERROR: cannot run command: ${msg}`;
    }

    let output = "";
    if (res.stdout) output += res.stdout;
    if (res.stderr) output += res.stderr ? (output ? "\n" : "") + res.stderr : "";
    if (res.exitCode !== 0) output += (output ? "\n" : "") + `[exit code: ${res.exitCode}]`;
    if (res.timedOut) output += (output ? "\n" : "") + `[killed: timed out after ${timeout}ms]`;
    if (res.aborted) output += (output ? "\n" : "") + "[killed: interrupted]";
    if (!output) output = "(no output)";

    const limit = resolveMaxOutput();
    if (output.length > limit) {
      output = capOutput(output, limit);
    }

    return output;
  },
});
