import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool, type ToolContext } from "./registry";
import "./files";

let dir = "";
function workspace(): string {
  dir = mkdtempSync(join(tmpdir(), "vc-diag-"));
  return dir;
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("post-edit diagnostics", () => {
  test("appends diagnostics output after a successful edit and runs only for edit tools", async () => {
    const w = workspace();
    const ctx: ToolContext = { cwd: w, diagnostics: { command: "echo lint-clean" } };
    const written = await executeTool("write_file", { path: "a.txt", content: "hi\n" }, ctx);
    expect(readFileSync(join(w, "a.txt"), "utf8")).toBe("hi\n");
    expect(written).toContain("[diagnostics: echo lint-clean — passed]");
    expect(written).toContain("lint-clean");

    const read = await executeTool("read_file", { path: "a.txt" }, ctx);
    expect(read).not.toContain("[diagnostics:");
  });

  test("reports a failing diagnostics command with its exit code and output", async () => {
    const w = workspace();
    const ctx: ToolContext = { cwd: w, diagnostics: { command: "echo type-error >&2; exit 3" } };
    const out = await executeTool("write_file", { path: "b.txt", content: "x" }, ctx);
    expect(out).toContain("[diagnostics: echo type-error >&2; exit 3 — exit 3]");
    expect(out).toContain("type-error");
  });

  test("skips diagnostics when no command is configured or the edit failed", async () => {
    const w = workspace();
    const plain = await executeTool("write_file", { path: "c.txt", content: "x" }, { cwd: w });
    expect(plain).not.toContain("[diagnostics:");
    const ctx: ToolContext = { cwd: w, diagnostics: { command: "echo should-not-run" } };
    const failed = await executeTool("edit_file", { path: "missing.txt", oldString: "a", newString: "b" }, ctx);
    expect(failed.startsWith("ERROR")).toBe(true);
    expect(failed).not.toContain("should-not-run");
  });
});
