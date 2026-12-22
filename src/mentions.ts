// `@path` mentions: attach a file's content (or a directory listing) to the
// prompt, the way Claude Code does. Only tokens at the start of the message or
// after whitespace count, so e-mail addresses are left alone.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const MAX_FILE_CHARS = 16_000;
const MAX_TOTAL_CHARS = 40_000;
const MAX_DIR_ENTRIES = 200;

export interface MentionExpansion {
  /** The prompt with attached context appended (unchanged when no mentions). */
  text: string;
  attached: string[];
  missing: string[];
}

function resolveMention(spec: string, cwd: string): string {
  if (spec.startsWith("~/") || spec.startsWith("~\\")) return join(homedir(), spec.slice(2));
  return isAbsolute(spec) ? resolve(spec) : resolve(cwd, spec);
}

export function expandAtMentions(input: string, cwd: string): MentionExpansion {
  const attached: string[] = [];
  const missing: string[] = [];
  const blocks: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  const re = /(^|\s)@([^\s@]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input))) {
    const raw = m[2].replace(/[.,;:!?)\]}'"]+$/, "");
    if (!raw) continue;
    const abs = resolveMention(raw, cwd);
    if (seen.has(abs)) continue;
    seen.add(abs);
    let st;
    try {
      st = statSync(abs);
    } catch {
      missing.push(raw);
      blocks.push(`### @${raw}\n(not found at ${abs})`);
      continue;
    }
    if (st.isDirectory()) {
      let rows: string[] = [];
      try {
        rows = readdirSync(abs, { withFileTypes: true })
          .filter((e) => e.name !== ".git")
          .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
          .slice(0, MAX_DIR_ENTRIES)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      } catch {
        rows = [];
      }
      attached.push(raw);
      const body = rows.join("\n") || "(empty directory)";
      blocks.push(`### @${raw} (directory)\n${body}`);
      total += body.length;
      continue;
    }
    if (!st.isFile()) {
      missing.push(raw);
      blocks.push(`### @${raw}\n(not a regular file)`);
      continue;
    }
    if (total >= MAX_TOTAL_CHARS) {
      blocks.push(`### @${raw}\n(skipped — attached context limit of ${MAX_TOTAL_CHARS} chars reached; read it with read_file)`);
      continue;
    }
    let content: string;
    try {
      content = readFileSync(abs, "utf8");
    } catch (err: any) {
      missing.push(raw);
      blocks.push(`### @${raw}\n(could not read: ${err?.message ?? String(err)})`);
      continue;
    }
    if (content.slice(0, 1000).includes("\u0000")) {
      blocks.push(`### @${raw}\n(binary file, ${st.size} bytes — not attached; use the right tool to inspect it)`);
      continue;
    }
    const clipped = content.length > MAX_FILE_CHARS;
    const body = clipped ? content.slice(0, MAX_FILE_CHARS) : content;
    attached.push(raw);
    total += body.length;
    blocks.push(`### @${raw}\n${clipped ? "(truncated — read the rest with read_file)\n" : ""}\`\`\`\n${body}\n\`\`\``);
  }
  if (!blocks.length) return { text: input, attached, missing };
  return {
    text: `${input}\n\nAttached context (from @mentions — already read, no need to re-read these unless you edit them):\n\n${blocks.join("\n\n")}`,
    attached,
    missing,
  };
}

/** Completions for a partial `@token` typed at the prompt (files + dirs). */
export function completeMention(cwd: string, token: string): { value: string; dir: boolean }[] {
  const spec = token.startsWith("@") ? token.slice(1) : token;
  const slash = Math.max(spec.lastIndexOf("/"), spec.lastIndexOf("\\"));
  const dirPart = slash === -1 ? "" : spec.slice(0, slash + 1);
  const base = slash === -1 ? spec : spec.slice(slash + 1);
  const searchDir = dirPart ? resolveMention(dirPart, cwd) : cwd;
  let entries;
  try {
    entries = readdirSync(searchDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.name !== ".git" && e.name.toLowerCase().startsWith(base.toLowerCase()))
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
    .slice(0, 50)
    .map((e) => ({ value: `@${dirPart}${e.name}${e.isDirectory() ? "/" : ""}`, dir: e.isDirectory() }));
}
