import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool, type ToolContext } from "./registry";
import "./files";

let tmpDir = "";
let prevRepoRoot: string | undefined;
afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  if (prevRepoRoot !== undefined) process.env.VIBECODER_REPO_ROOT = prevRepoRoot;
  else delete process.env.VIBECODER_REPO_ROOT;
});

function setup(): ToolContext {
  tmpDir = mkdtempSync(join(tmpdir(), "vc-fresh-"));
  prevRepoRoot = process.env.VIBECODER_REPO_ROOT;
  process.env.VIBECODER_REPO_ROOT = tmpDir;
  return { cwd: tmpDir };
}

describe("edit freshness guard", () => {
  test("refuses edit_file after an external change until re-read", async () => {
    const ctx = setup();
    const path = join(tmpDir, "a.txt");
    await executeTool("write_file", { path, content: "alpha" }, ctx);
    await executeTool("read_file", { path }, ctx);
    writeFileSync(path, "alpha changed externally, longer");
    const stale = await executeTool("edit_file", { path, oldString: "alpha", newString: "beta" }, ctx);
    expect(stale).toContain("changed on disk since it was last read");
    await executeTool("read_file", { path }, ctx);
    const ok = await executeTool("edit_file", { path, oldString: "longer", newString: "shorter" }, ctx);
    expect(ok).toContain("Edited");
  });

  test("refuses write_file over a file changed externally after read", async () => {
    const ctx = setup();
    const path = join(tmpDir, "b.txt");
    await executeTool("write_file", { path, content: "v1" }, ctx);
    await executeTool("read_file", { path }, ctx);
    writeFileSync(path, "external edit");
    const stale = await executeTool("write_file", { path, content: "v3" }, ctx);
    expect(stale).toContain("changed on disk since it was last read");
  });
});
