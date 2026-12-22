import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "./registry";
import { killAllBackgroundJobs, onBackgroundExit } from "./background";

let dir = "";
afterEach(() => {
  killAllBackgroundJobs();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("background bash jobs", () => {
  test("starts a job, reads its output, and kills it", async () => {
    dir = mkdtempSync(join(tmpdir(), "vc-bg-"));
    const ctx = { cwd: dir };
    const started = await executeTool("bash_background", { command: "echo hello-bg-123" }, ctx);
    const m = started.match(/Started (bg-\d+)/);
    expect(m).not.toBeNull();
    const id = m![1];

    let out = "";
    for (let i = 0; i < 20; i++) {
      out += await executeTool("bash_output", { id, waitMs: 500 }, ctx) + "\n";
      if (out.includes("exited")) break;
    }
    expect(out).toContain("hello-bg-123");
    expect(await executeTool("bash_output", { id: "bg-99999" }, ctx)).toContain("ERROR");

    const killed = await executeTool("bash_kill", { id }, ctx);
    expect(killed).toContain(id);
  });

  test("lists running jobs when id is omitted", async () => {
    dir = mkdtempSync(join(tmpdir(), "vc-bg-"));
    const ctx = { cwd: dir };
    const started = await executeTool("bash_background", { command: "sleep 30" }, ctx);
    const id = started.match(/Started (bg-\d+)/)![1];
    const list = await executeTool("bash_output", {}, ctx);
    expect(list).toContain(id);
    const stopped = await executeTool("bash_kill", { id }, ctx);
    // Under heavy parallel load the spawned `sleep` can exit before the kill
    // lands; either way the job must be gone from the list right after.
    expect(stopped).toContain(id);
    expect(await executeTool("bash_output", {}, ctx)).not.toContain(id);
  });

  test("notifies exit listeners when a job finishes on its own, but not when killed", async () => {
    dir = mkdtempSync(join(tmpdir(), "vc-bg-"));
    const ctx = { cwd: dir };
    const exits: Array<{ id: string; command: string; exitCode: number | null }> = [];
    const off = onBackgroundExit((info) => exits.push(info));
    try {
      const started = await executeTool("bash_background", { command: "echo done-now" }, ctx);
      const id = started.match(/Started (bg-\d+)/)![1];
      for (let i = 0; i < 20 && !exits.some((e) => e.id === id); i++) {
        await executeTool("bash_output", { id, waitMs: 500 }, ctx);
      }
      const hit = exits.find((e) => e.id === id);
      expect(hit).toBeDefined();
      expect(hit!.exitCode).toBe(0);
      expect(hit!.command).toContain("echo done-now");

      const sleeper = await executeTool("bash_background", { command: "sleep 30" }, ctx);
      const sid = sleeper.match(/Started (bg-\d+)/)![1];
      await executeTool("bash_kill", { id: sid }, ctx);
      await new Promise((r) => setTimeout(r, 300));
      expect(exits.some((e) => e.id === sid)).toBe(false);
    } finally {
      off();
    }
  });
});
