import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearHooks, configureHooks, runHooks, type HookContext } from "./hooks";

let dir = "";
function workspace(): string {
  dir = mkdtempSync(join(tmpdir(), "vc-hooks-"));
  return dir;
}

afterEach(() => {
  clearHooks();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function ctx(cwd: string): HookContext {
  return { cwd, messages: [], toolCtx: {} };
}

describe("shell hooks", () => {
  test("beforeTool exit 2 blocks the matching tool with the hook output as reason", async () => {
    const w = workspace();
    configureHooks({
      beforeTool: [{ matcher: "^write_file$", command: "echo 'no writes today' >&2; exit 2" }],
    });
    const blocked = await runHooks({ kind: "beforeTool", context: ctx(w), toolName: "write_file", toolArgs: {} });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("no writes today");

    const other = await runHooks({ kind: "beforeTool", context: ctx(w), toolName: "read_file", toolArgs: {} });
    expect(other.blocked).toBe(false);
  });

  test("non-zero exits other than 2 are advisory and do not block", async () => {
    const w = workspace();
    configureHooks({ beforeTool: [{ command: "exit 1" }] });
    const out = await runHooks({ kind: "beforeTool", context: ctx(w), toolName: "bash", toolArgs: {} });
    expect(out.blocked).toBe(false);
  });

  test("beforePrompt exit 2 blocks the turn and receives the prompt in the environment", async () => {
    const w = workspace();
    configureHooks({
      beforePrompt: [{ command: 'if [ "$VIBECODER_HOOK_PROMPT" = "forbidden" ]; then echo blocked-prompt; exit 2; fi' }],
    });
    const blocked = await runHooks({ kind: "beforePrompt", context: ctx(w), userInput: "forbidden" });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("blocked-prompt");

    const ok = await runHooks({ kind: "beforePrompt", context: ctx(w), userInput: "allowed" });
    expect(ok.blocked).toBe(false);
  });

  test("configureHooks replaces the previous config and clearHooks unregisters", async () => {
    const w = workspace();
    configureHooks({ beforeTool: [{ command: "exit 2" }] });
    expect((await runHooks({ kind: "beforeTool", context: ctx(w), toolName: "bash", toolArgs: {} })).blocked).toBe(true);
    configureHooks({});
    expect((await runHooks({ kind: "beforeTool", context: ctx(w), toolName: "bash", toolArgs: {} })).blocked).toBe(false);
    configureHooks({ beforeTool: [{ command: "exit 2" }] });
    clearHooks();
    expect((await runHooks({ kind: "beforeTool", context: ctx(w), toolName: "bash", toolArgs: {} })).blocked).toBe(false);
  });
});
