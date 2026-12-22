import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampContextBlock, contextBudgetTokens, loadContextPrompt, loadNestedProjectContext, loadProjectContext } from "./project-context";
import { estimateTokens } from "./llm/tokens";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function workspace(): string {
  dir = mkdtempSync(join(tmpdir(), "vc-projctx-"));
  return dir;
}

describe("loadProjectContext", () => {
  test("prefers AGENTS.md over CLAUDE.md", () => {
    const w = workspace();
    writeFileSync(join(w, "AGENTS.md"), "project rules");
    writeFileSync(join(w, "CLAUDE.md"), "claude rules");
    const ctx = loadProjectContext(w);
    expect(ctx.content).toBe("project rules");
    expect(ctx.source).toBe(join(w, "AGENTS.md"));
  });

  test("falls back to CLAUDE.md and nested locations", () => {
    const w = workspace();
    writeFileSync(join(w, "CLAUDE.md"), "claude rules");
    expect(loadProjectContext(w).content).toBe("claude rules");
    const nested = workspace();
    mkdirSync(join(nested, ".vibecoder"));
    writeFileSync(join(nested, ".vibecoder", "AGENTS.md"), "nested rules");
    expect(loadProjectContext(nested).content).toBe("nested rules");
  });

  test("returns empty context when no instructions exist", () => {
    const w = workspace();
    const ctx = loadProjectContext(w);
    expect(ctx.content).toBe("");
    expect(ctx.source).toBe("");
  });

  test("loadContextPrompt renders project instructions into the prompt", () => {
    const w = workspace();
    writeFileSync(join(w, "AGENTS.md"), "use tabs not spaces");
    const prompt = loadContextPrompt(w);
    expect(prompt).toContain("Project Instructions");
    expect(prompt).toContain("use tabs not spaces");
    expect(loadContextPrompt(workspace())).not.toContain("Project Instructions (from " + join(w, "AGENTS.md"));
  });

  test("@import lines inline another file and skip cycles", () => {
    const w = workspace();
    mkdirSync(join(w, "docs"));
    writeFileSync(join(w, "docs", "rules.md"), "imported rule");
    writeFileSync(join(w, "docs", "cycle.md"), "@rules.md\n@cycle.md\n");
    writeFileSync(join(w, "AGENTS.md"), "root rules\n@docs/cycle.md\ninline @docs/rules.md stays\n");
    const ctx = loadProjectContext(w);
    expect(ctx.content).toContain("root rules");
    expect(ctx.content).toContain("imported rule");
    expect(ctx.content).toContain("<!-- imported from docs/cycle.md -->");
    expect(ctx.content).toContain("<!-- imported from rules.md -->");
    expect(ctx.content).toContain("recursive import");
    // Only a standalone @file.md line is an import.
    expect(ctx.content).toContain("inline @docs/rules.md stays");
  });

  test("loadNestedProjectContext finds subdirectory instructions, skipping ignored dirs", () => {
    const w = workspace();
    mkdirSync(join(w, "packages", "api"), { recursive: true });
    writeFileSync(join(w, "packages", "api", "AGENTS.md"), "api rules");
    mkdirSync(join(w, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(w, "node_modules", "dep", "AGENTS.md"), "dep rules");
    const nested = loadNestedProjectContext(w);
    expect(nested.map((n) => n.content)).toContain("api rules");
    expect(nested.some((n) => n.content.includes("dep rules"))).toBe(false);
    const prompt = loadContextPrompt(w);
    expect(prompt).toContain("api rules");
  });
});

describe("contextBudgetTokens", () => {
  test("no caps: block is left untouched", () => {
    expect(contextBudgetTokens({ baseTokens: 2000 })).toBeUndefined();
  });

  test("uses the tighter of per-request and per-minute caps", () => {
    const byRequest = contextBudgetTokens({ maxInputTokens: 7000, baseTokens: 1950 });
    const byMinute = contextBudgetTokens({ maxInputTokens: 16000, maxInputTokensPerMinute: 7000, baseTokens: 1950 });
    expect(byMinute).toBe(byRequest);
    expect(byMinute!).toBeGreaterThan(0);
    expect(byMinute!).toBeLessThan(2000);
  });

  test("tool schemas shrink the allowance; an over-cap base leaves zero", () => {
    const noTools = contextBudgetTokens({ maxInputTokens: 24000, baseTokens: 1950 });
    const withTools = contextBudgetTokens({ maxInputTokens: 24000, baseTokens: 1950, toolsTokens: 6500 });
    expect(withTools!).toBeGreaterThan(0);
    expect(withTools!).toBeLessThan(noTools!);
    expect(contextBudgetTokens({ maxInputTokens: 7000, baseTokens: 4000 })).toBe(0);
  });
});

describe("clampContextBlock", () => {
  test("leaves a block that already fits untouched", () => {
    expect(clampContextBlock("short rules", 100)).toBe("short rules");
  });

  test("clamps to the token budget at a line boundary and says so", () => {
    const block = Array.from({ length: 200 }, (_, i) => `- rule number ${i} about the project`).join("\n");
    const out = clampContextBlock(block, 120);
    expect(estimateTokens(out)).toBeLessThanOrEqual(122);
    expect(out.endsWith("\n…[project instructions truncated to fit the model's input budget]")).toBe(true);
    const keptLines = out.split("\n").slice(0, -1);
    expect(keptLines.length).toBeGreaterThan(5);
    expect(keptLines.every((l) => l.startsWith("- rule number "))).toBe(true);
    expect(out.length).toBeLessThan(block.length);
  });

  test("drops the block when even the truncation note does not fit", () => {
    expect(clampContextBlock("some rules", 3)).toBe("");
  });
});
