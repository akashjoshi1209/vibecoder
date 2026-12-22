// Project context loading: reads AGENTS.md (or CLAUDE.md) from the workspace
// and injects it into the system prompt so the agent knows project conventions.
// Supports `@path.md` import lines inside instruction files and nested
// AGENTS.md/CLAUDE.md files in subdirectories (bounded depth and count).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { estimateTokens } from "./llm/tokens";

const PROJECT_CONTEXT_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".vibecoder/AGENTS.md",
  ".claude/agents.md",
  ".claude/CLAUDE.md",
  ".agents.md",
];

const NESTED_CONTEXT_FILES = ["AGENTS.md", "CLAUDE.md", ".agents.md"];
const SCAN_SKIP = new Set([
  "node_modules", ".git", ".vibecoder", ".claude", "dist", "build", "out", ".next", ".nuxt",
  "target", "coverage", "__pycache__", ".venv", "venv", "vendor", ".idea", ".vscode",
]);
const MAX_IMPORT_DEPTH = 5;
const MAX_NESTED_FILES = 12;
const MAX_NESTED_DEPTH = 3;
const MAX_CONTEXT_CHARS = 60_000;

export interface ProjectContext {
  dir: string;
  content: string;
  source: string;
}

function expandFile(file: string, seen: Set<string>, depth: number): string {
  if (depth > MAX_IMPORT_DEPTH) return "";
  const key = resolve(file).toLowerCase();
  if (seen.has(key)) return `(skipped recursive import of ${file})`;
  seen.add(key);
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return "";
  }
  // `@path/to/file.md` alone on a line imports that file relative to this one
  // (or absolute, or ~/...). Anything else on the line is left untouched.
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*@(\S+\.md)\s*$/.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const spec = m[1];
    const target = spec.startsWith("~/") || spec.startsWith("~\\")
      ? join(homedir(), spec.slice(2))
      : isAbsolute(spec)
        ? spec
        : resolve(dirname(file), spec);
    if (!existsSync(target)) {
      out.push(line);
      continue;
    }
    const body = expandFile(target, seen, depth + 1);
    out.push(`<!-- imported from ${spec} -->\n${body}`);
  }
  return out.join("\n");
}

export function loadProjectContext(workspace: string): ProjectContext {
  for (const relPath of PROJECT_CONTEXT_FILES) {
    const fullPath = join(workspace, relPath);
    if (existsSync(fullPath)) {
      let content = "";
      try {
        content = expandFile(fullPath, new Set(), 0);
      } catch {
        continue;
      }
      if (content.trim()) {
        return { dir: workspace, content, source: fullPath };
      }
    }
  }
  return { dir: "", content: "", source: "" };
}

/** AGENTS.md / CLAUDE.md files in subdirectories, nearest first, bounded. */
export function loadNestedProjectContext(workspace: string): ProjectContext[] {
  const found: ProjectContext[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_NESTED_DEPTH || found.length >= MAX_NESTED_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (depth > 0) {
      for (const name of NESTED_CONTEXT_FILES) {
        if (!entries.some((e) => e.isFile() && e.name === name)) continue;
        const full = join(dir, name);
        try {
          const content = expandFile(full, new Set(), 0);
          if (content.trim()) found.push({ dir, content, source: full });
        } catch {
          /* unreadable nested file is skipped */
        }
        break;
      }
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || SCAN_SKIP.has(e.name) || e.name.startsWith(".")) continue;
      walk(join(dir, e.name), depth + 1);
    }
  };
  walk(workspace, 0);
  return found;
}

export function buildProjectPrompt(ctx: ProjectContext): string {
  if (!ctx.content) return "";
  return `\n\n## Project Instructions (from ${ctx.source})\n\n${ctx.content}\n`;
}

/** Load personal fallback AGENTS.md from ~/.vibecoder/AGENTS.md. */
export function loadPersonalContext(): ProjectContext {
  const p = join(homedir(), ".vibecoder", "AGENTS.md");
  if (existsSync(p)) {
    try {
      const content = expandFile(p, new Set(), 0);
      if (content.trim()) return { dir: p, content, source: p };
    } catch {
      /* unreadable personal context is skipped */
    }
  }
  return { dir: "", content: "", source: "" };
}

/** Workspace instructions (root + nested) plus personal preferences. */
export function loadContextPrompt(workspace: string): string {
  const project = loadProjectContext(workspace);
  const personal = loadPersonalContext();
  let out = buildProjectPrompt(project);
  let total = out.length;
  for (const nested of loadNestedProjectContext(workspace)) {
    if (nested.source === project.source) continue;
    const block = buildProjectPrompt(nested);
    if (total + block.length > MAX_CONTEXT_CHARS) break;
    out += block;
    total += block.length;
  }
  if (personal.content && personal.source !== project.source && total + personal.content.length <= MAX_CONTEXT_CHARS) {
    out += buildProjectPrompt(personal);
  }
  return out;
}

/** Same safety margin the agent loop trims against, so the clamped request
 *  stays under the provider's real cap when the token estimate runs low. */
const CONTEXT_SAFETY_FACTOR = 1.3;

/** Estimated tokens the project-instructions block may use on a route whose
 *  hard input cap is the tighter of `maxInputTokens` and
 *  `maxInputTokensPerMinute` (providers like Groq enforce ITPM per request).
 *  The system prompt is never trimmed by the loop, so an oversized context
 *  block used to make every request overflow before the conversation started.
 *  Undefined when the route has no cap (leave the block untouched). */
export function contextBudgetTokens(opts: {
  maxInputTokens?: number;
  maxInputTokensPerMinute?: number;
  baseTokens: number;
  toolsTokens?: number;
}): number | undefined {
  const caps = [opts.maxInputTokens, opts.maxInputTokensPerMinute].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0,
  );
  if (!caps.length) return undefined;
  const budget = Math.floor(Math.min(...caps) / CONTEXT_SAFETY_FACTOR);
  const tools = opts.toolsTokens ?? 0;
  // The loop reserves the never-trimmed prompt + tool schemas (divided by the
  // safety factor) out of the same budget. On top of that the conversation
  // needs room: tool loops want a real slice, a toolless chat turn only a
  // short message and a reply.
  const fixed = opts.baseTokens + Math.floor((opts.baseTokens + tools) / CONTEXT_SAFETY_FACTOR);
  const reserve = tools > 0 ? Math.floor(budget * 0.4) : 240;
  const room = budget - fixed - reserve;
  if (room <= 0) return 0;
  return Math.floor(room / (1 + 1 / CONTEXT_SAFETY_FACTOR));
}

/** Clamp a context block to `maxTokens` estimated tokens, preferring a line
 *  boundary near the cut and noting that the rest was dropped. */
export function clampContextBlock(block: string, maxTokens: number): string {
  if (!block || estimateTokens(block) <= maxTokens) return block;
  const note = "\n…[project instructions truncated to fit the model's input budget]";
  const keep = maxTokens - estimateTokens(note);
  if (keep <= 0) return "";
  let lo = 0;
  let hi = block.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(block.slice(0, mid)) <= keep) lo = mid;
    else hi = mid - 1;
  }
  const nl = block.lastIndexOf("\n", lo);
  const cut = nl > lo * 0.8 ? nl : lo;
  return block.slice(0, cut).trimEnd() + note;
}
