// Subagent presets: `.vibecoder/agents/<name>.md` (project) and
// `~/.vibecoder/agents/<name>.md` (user). Optional YAML-ish frontmatter
// (`description`, `budget`, `worktree`) and a markdown body used as the child's
// system prompt. Plus a thin git-worktree helper so a child can run isolated.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnCollect } from "./tools/proc";
import { filterEnv } from "./permissions";

export interface AgentPreset {
  name: string;
  description: string;
  systemPrompt: string;
  budget?: number;
  worktree: boolean;
  scope: "project" | "user";
}

const NAME_RE = /^[A-Za-z0-9_-]+$/;

export function parseAgentFile(raw: string): { meta: Record<string, string>; body: string } {
  const text = raw.replace(/\r\n?/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: m[2].trim() };
}

function agentDirs(cwd: string): { dir: string; scope: "project" | "user" }[] {
  return [
    { dir: join(cwd, ".vibecoder", "agents"), scope: "project" },
    { dir: join(homedir(), ".vibecoder", "agents"), scope: "user" },
  ];
}

export function loadAgentPreset(cwd: string, name: string): AgentPreset | null {
  if (!NAME_RE.test(name)) return null;
  for (const { dir, scope } of agentDirs(cwd)) {
    const file = join(dir, `${name}.md`);
    if (!existsSync(file)) continue;
    try {
      const { meta, body } = parseAgentFile(readFileSync(file, "utf8"));
      const budgetNum = meta.budget ? parseInt(meta.budget, 10) : NaN;
      return {
        name,
        description: meta.description ?? "",
        systemPrompt: body,
        budget: Number.isFinite(budgetNum) && budgetNum > 0 ? budgetNum : undefined,
        worktree: /^(true|yes|1)$/i.test(meta.worktree ?? ""),
        scope,
      };
    } catch {
      return null;
    }
  }
  return null;
}

export function listAgentPresets(cwd: string): AgentPreset[] {
  const seen = new Set<string>();
  const out: AgentPreset[] = [];
  for (const { dir } of agentDirs(cwd)) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
    } catch {
      continue;
    }
    for (const n of names.sort()) {
      if (seen.has(n) || !NAME_RE.test(n)) continue;
      seen.add(n);
      const p = loadAgentPreset(cwd, n);
      if (p) out.push(p);
    }
  }
  return out;
}

export interface Worktree {
  path: string;
  remove(): Promise<void>;
}

/** Detached worktree of HEAD in a temp dir. The caller decides whether to keep
 *  it (successful child work) or remove it. */
export async function createWorktree(
  repoCwd: string,
): Promise<{ ok: true; worktree: Worktree } | { ok: false; error: string }> {
  const env = filterEnv(process.env, undefined);
  const top = await spawnCollect({ cmd: ["git", "rev-parse", "--show-toplevel"], cwd: repoCwd, env, timeoutMs: 15_000 });
  if (top.exitCode !== 0) return { ok: false, error: "not a git repository" };
  const repo = top.stdout.trim();
  const head = await spawnCollect({ cmd: ["git", "rev-parse", "--verify", "HEAD"], cwd: repo, env, timeoutMs: 15_000 });
  if (head.exitCode !== 0) return { ok: false, error: "repository has no commits yet" };
  const path = join(tmpdir(), `vibecoder-wt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  const add = await spawnCollect({ cmd: ["git", "worktree", "add", "--detach", path, "HEAD"], cwd: repo, env, timeoutMs: 60_000 });
  if (add.exitCode !== 0) {
    return { ok: false, error: (add.stderr || add.stdout).trim().slice(0, 300) || `git worktree add exited ${add.exitCode}` };
  }
  return {
    ok: true,
    worktree: {
      path,
      remove: async () => {
        await spawnCollect({ cmd: ["git", "worktree", "remove", "--force", path], cwd: repo, env, timeoutMs: 60_000 });
      },
    },
  };
}
