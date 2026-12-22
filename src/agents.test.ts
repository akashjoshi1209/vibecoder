import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, listAgentPresets, loadAgentPreset, parseAgentFile } from "./agents";
import { spawnCollect } from "./tools/proc";

let dir = "";
const worktrees: string[] = [];
function workspace(): string {
  dir = mkdtempSync(join(tmpdir(), "vc-agents-"));
  return dir;
}

afterEach(() => {
  for (const p of worktrees.splice(0)) rmSync(p, { recursive: true, force: true });
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("agent presets", () => {
  test("parses frontmatter metadata and the system-prompt body", () => {
    const { meta, body } = parseAgentFile("---\ndescription: \"Reviews diffs\"\nbudget: 8\nworktree: true\n---\nYou are a reviewer.\n");
    expect(meta.description).toBe("Reviews diffs");
    expect(meta.budget).toBe("8");
    expect(body).toBe("You are a reviewer.");
    expect(parseAgentFile("just a prompt").meta).toEqual({});
  });

  test("loads project presets before user presets and lists them", () => {
    const w = workspace();
    mkdirSync(join(w, ".vibecoder", "agents"), { recursive: true });
    writeFileSync(join(w, ".vibecoder", "agents", "reviewer.md"), "---\nbudget: 6\nworktree: yes\n---\nReview carefully.");
    const p = loadAgentPreset(w, "reviewer");
    expect(p).not.toBeNull();
    expect(p!.scope).toBe("project");
    expect(p!.budget).toBe(6);
    expect(p!.worktree).toBe(true);
    expect(p!.systemPrompt).toBe("Review carefully.");
    expect(loadAgentPreset(w, "../escape")).toBeNull();
    expect(listAgentPresets(w).some((a) => a.name === "reviewer")).toBe(true);
  });
});

describe("createWorktree", () => {
  test("creates a detached worktree of HEAD and removes it on request", async () => {
    const w = workspace();
    const git = ["git", "-c", "user.email=test@example.com", "-c", "user.name=Test"];
    await spawnCollect({ cmd: [...git, "init"], cwd: w, timeoutMs: 15_000 });
    writeFileSync(join(w, "a.txt"), "hello");
    await spawnCollect({ cmd: ["git", "add", "a.txt"], cwd: w, timeoutMs: 15_000 });
    await spawnCollect({ cmd: [...git, "commit", "-m", "init"], cwd: w, timeoutMs: 15_000 });

    const created = await createWorktree(w);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    worktrees.push(created.worktree.path);
    expect(existsSync(join(created.worktree.path, "a.txt"))).toBe(true);

    await created.worktree.remove();
    expect(existsSync(created.worktree.path)).toBe(false);
  });

  test("reports non-git directories as an error", async () => {
    const w = workspace();
    const created = await createWorktree(w);
    expect(created.ok).toBe(false);
  });
});
