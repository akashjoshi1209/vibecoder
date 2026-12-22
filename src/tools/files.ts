import { registerTool, type ToolContext } from "./registry";
import { resolve, pathDenied } from "./fs-utils";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { readFile as readFileAsync, stat, writeFile as writeFileAsync } from "node:fs/promises";
import { isSelfFile, isProtectedFile, auditSelfEdit } from "../self-edit";
import { recordChange, isChangeStorePath } from "../changelog";

async function fileText(p: string): Promise<string> {
  try {
    return await readFileAsync(p, "utf8");
  } catch {
    return "";
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// Last-seen signature for files this process has read or written. An edit or
// overwrite of a file another process changed in the meantime is refused so the
// agent re-reads instead of clobbering fresh work.
const lastSeen = new Map<string, string>();

async function fileSig(p: string): Promise<string | null> {
  try {
    const s = await stat(p);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
}

async function staleError(p: string): Promise<string | null> {
  const seen = lastSeen.get(p);
  if (!seen) return null;
  const cur = await fileSig(p);
  if (!cur || cur === seen) return null;
  return `ERROR: ${p} changed on disk since it was last read. Call read_file on it again before editing or overwriting.`;
}

function protectedError(p: string): string {
  return `ERROR: SELF-EDIT PROTECTED — ${p} is the append-only audit ledger. It cannot be modified or deleted; self-edits are recorded there automatically.`;
}

function changeStoreError(p: string): string {
  return `ERROR: AUDIT TRAIL PROTECTED — ${p} is the change log or its undo store. The agent cannot rewrite its own record of what it changed; that would make /diff and /revert worthless.`;
}

/** Record the mutation so /diff can list it and /revert can undo it. */
async function logChange(
  tool: string,
  p: string,
  ctx: ToolContext,
  before: string | null,
  after: string,
  note: string,
): Promise<string> {
  try {
    const entry = recordChange({ tool, path: p, cwd: ctx.cwd, beforeText: before, afterText: after, note });
    return `recorded in this session's change log — /diff to review, /revert to undo`;
  } catch (err: any) {
    return `WARNING: wrote the file but could not record it in the change log (${err?.message ?? err}) — /revert will not cover it`;
  }
}

async function preWriteNote(p: string, content: string): Promise<{ ok: boolean; note: string }> {
  if (isProtectedFile(p)) return { ok: false, note: protectedError(p) };
  if (isChangeStorePath(p)) return { ok: false, note: changeStoreError(p) };
  if (isSelfFile(p)) {
    const before = (await fileExists(p)) ? await fileText(p) : "";
    return { ok: true, note: auditSelfEdit("write_file", p, before, content, `wrote ${content.length} bytes`) };
  }
  return { ok: true, note: "" };
}

function formatSize(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / (1024 * 1024)).toFixed(1)}M`;
}

registerTool({
  definition: {
    type: "function",
    function: {
      name: "list_dir",
      description:
        "List the contents of a directory (non-recursive). Subdirectories are shown first with a trailing slash, then files with their size.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory to list (optional, defaults to the working directory)" },
        },
        required: [],
      },
    },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const p = args.path ? resolve(String(args.path), ctx) : ctx.cwd;
    const denied = pathDenied(p, ctx, "fs.read", "list_dir");
    if (denied) return denied;
    let entries;
    try {
      entries = readdirSync(p, { withFileTypes: true });
    } catch (err: any) {
      return `ERROR: cannot list directory: ${err?.message ?? String(err)}`;
    }
    const rows: string[] = [];
    for (const e of entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    })) {
      if (e.isDirectory()) {
        rows.push(`${e.name}/`);
      } else if (e.isFile()) {
        let size = "";
        try {
          const st = statSync(join(p, e.name));
          size = formatSize(st.size);
        } catch {
          size = "?";
        }
        rows.push(`${e.name}\t${size}`);
      } else {
        rows.push(`${e.name}  (${e.isSymbolicLink() ? "symlink" : "special"})`);
      }
    }
    return rows.length ? rows.join("\n") : `(empty directory: ${p})`;
  },
});

registerTool({
  definition: {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a file from disk. Reads up to 2000 lines from the start, or from the given offset. Use for understanding existing code.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute path to the file" },
          offset: { type: "number", description: "Line number to start reading from (optional)" },
          limit: { type: "number", description: "Max lines to read (optional)" },
        },
        required: ["path"],
      },
    },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const p = resolve(String(args.path), ctx);
    const denied = pathDenied(p, ctx, "fs.read", "read_file");
    if (denied) return denied;
    if (!(await fileExists(p))) return `ERROR: file not found: ${p}`;
    const text = await fileText(p);
    const sig = await fileSig(p);
    if (sig) lastSeen.set(p, sig);
    const lines = text.split("\n");
    const totalLines = lines.length;
    // Offset 0 (or a negative/NaN value) then `lines.slice(-1)` would read the
    // LAST line; clamp so indexes always mean "1-based line number".
    const offset = Math.max(1, Number(args.offset ?? 1) || 1);
    if (offset > totalLines) return `(file has ${totalLines} line(s); offset ${offset} is past the end)`;
    const limit = Math.max(0, Number(args.limit ?? 2000) || 2000);
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const shown = slice.length;
    const out = slice.map((l, i) => `${offset + i}: ${l}`).join("\n");
    return shown < totalLines - offset + 1 && limit > 0
      ? out + `\n...(${totalLines - offset + 1 - shown} more line(s) not shown)`
      : out;
  },
});

registerTool({
  definition: {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Write content to a file, overwriting it. Creates parent directories. Use for creating new files or complete rewrites. The full file content must be provided.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute path to the file" },
          content: { type: "string", description: "Full file content to write" },
        },
        required: ["path", "content"],
      },
    },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    if (ctx.planPhase)
      return `BLOCKED IN PLAN MODE: write_file is disabled while investigating. Record what you would write in your PLAN (FILES: ...) instead; the human approves before any file is touched.`;
    const p = resolve(String(args.path), ctx);
    const denied = pathDenied(p, ctx, "fs.write", "write_file");
    if (denied) return denied;
    const content = String(args.content ?? "");
    const guard = await preWriteNote(p, content);
    if (!guard.ok) return guard.note;
    const stale = await staleError(p);
    if (stale) return stale;
    // Capture the pre-image before the write lands; after this point it is gone.
    const before = (await fileExists(p)) ? await fileText(p) : null;
    mkdirSync(dirname(p), { recursive: true });
    await writeFileAsync(p, content, "utf8");
    const sig = await fileSig(p);
    if (sig) lastSeen.set(p, sig);
    const trail = await logChange("write_file", p, ctx, before, content, before === null ? "created" : `overwrote ${before.length} bytes`);
    return `Wrote ${content.length} bytes to ${p}\n${trail}${guard.note ? "\n" + guard.note : ""}`;
  },
});

registerTool({
  definition: {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Perform an exact string replacement in a file. Use to modify part of a file without rewriting the whole thing. By default replaces only the first occurrence; set replaceAll to true to replace every occurrence.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute path to the file" },
          oldString: { type: "string", description: "The exact text to find and replace" },
          newString: { type: "string", description: "The replacement text" },
          replaceAll: { type: "boolean", description: "When true, replace every occurrence (default: false — only first)" },
        },
        required: ["path", "oldString", "newString"],
      },
    },
  },
  async run(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    if (ctx.planPhase)
      return `BLOCKED IN PLAN MODE: edit_file is disabled while investigating. Describe the exact change in your PLAN instead; the human approves before any file is touched.`;
    const p = resolve(String(args.path), ctx);
    const denied = pathDenied(p, ctx, "fs.write", "edit_file");
    if (denied) return denied;
    const oldString = String(args.oldString ?? "");
    const newString = String(args.newString ?? "");
    const replaceAll = Boolean(args.replaceAll);
    if (!(await fileExists(p))) return `ERROR: file not found: ${p}`;
    if (isProtectedFile(p)) return protectedError(p);
    if (isChangeStorePath(p)) return changeStoreError(p);
    const stale = await staleError(p);
    if (stale) return stale;
    const text = await fileText(p);
    if (!oldString) return `ERROR: oldString cannot be empty`;
    const count = text.split(oldString).length - 1;
    if (count === 0) return `ERROR: oldString not found in file`;
    let updated: string;
    if (replaceAll) {
      updated = text.split(oldString).join(newString);
    } else {
      if (count > 1) return `ERROR: found ${count} matches; provide more surrounding context (oldString must be unique) or set replaceAll=true to replace all`;
      // Function replacer: a string replacement would interpret `$&`, `$1`,
      // `$$` in newString as patterns and corrupt code containing them.
      updated = text.replace(oldString, () => newString);
    }
    await writeFileAsync(p, updated, "utf8");
    const sig = await fileSig(p);
    if (sig) lastSeen.set(p, sig);
    const replaced = replaceAll ? count : 1;
    const note = isSelfFile(p)
      ? auditSelfEdit("edit_file", p, text, updated, `replaced ${replaced} occurrence${replaced > 1 ? "s" : ""}`)
      : "";
    const trail = await logChange("edit_file", p, ctx, text, updated, `replaced ${replaced} occurrence${replaced > 1 ? "s" : ""}`);
    return `Edited ${p}: replaced ${replaced} occurrence${replaced > 1 ? "s" : ""}\n${trail}${note ? "\n" + note : ""}`;
  },
});
