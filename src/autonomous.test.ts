// Autonomous loop: control markers, verifier feedback, budget/limit nudges,
// iteration caps, aborts, unattended approval policy and argument parsing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTONOMOUS_CONTINUE,
  AUTONOMOUS_DONE,
  createMarkerFilter,
  parseAutoArgs,
  parseAutoMarkers,
  runAutonomousLoop,
  tokenizeAutoArgs,
  type AutoRunDeps,
} from "./autonomous";
import { registerTool, type ToolContext } from "./tools/registry";
import "./tools/bash";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vc-autonomous-"));
  process.env.VIBECODER_SESSION_DIR = dir;
  delete process.env.VIBECODER_CONFIG;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VIBECODER_SESSION_DIR;
  delete process.env.VIBECODER_CONFIG;
});

let probeRuns = 0;
registerTool({
  definition: {
    type: "function",
    function: { name: "auto_probe", description: "probe", parameters: { type: "object", properties: {} } },
  },
  async run(_args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    probeRuns++;
    writeFileSync(join(ctx.cwd, "probe.txt"), "ran");
    return "probe ok";
  },
});

type FakeReply = { text?: string; toolCalls?: any[]; finishReason?: string };
type FakeProvider = { streamChat: (opts: any, onChunk?: (c: any) => void) => Promise<any> };

function scripted(replies: FakeReply[], onCall?: (n: number) => void) {
  const calls: Array<{ messages: any[]; model: string }> = [];
  let n = 0;
  const provider: FakeProvider = {
    streamChat: async (opts: any) => {
      calls.push({ messages: opts.messages, model: opts.model });
      const reply = replies[Math.min(n, replies.length - 1)];
      onCall?.(n);
      n++;
      return { text: reply.text ?? "", toolCalls: reply.toolCalls ?? [], finishReason: reply.finishReason ?? "stop" };
    },
  };
  return { provider, calls };
}

function deps(provider: FakeProvider, over: Partial<AutoRunDeps> = {}): AutoRunDeps {
  return {
    config: { systemPrompt: "sys" } as any,
    router: {
      resolve: async () => ({ provider, model: "stub/model", providerName: "stub" }),
      fallbackSide: () => null,
    } as any,
    cwd: dir,
    ...over,
  };
}

describe("parseAutoMarkers", () => {
  test("extracts DONE, strips the marker line and keeps the summary", () => {
    const m = parseAutoMarkers("Fixed the bug.\n**AUTONOMOUS_DONE**");
    expect(m.done).toBe(true);
    expect(m.next).toBeUndefined();
    expect(m.clean).toBe("Fixed the bug.");
  });

  test("extracts CONTINUE with the next step, even on the same line as text", () => {
    const m = parseAutoMarkers("Part 1 done. AUTONOMOUS_CONTINUE: write the tests");
    expect(m.done).toBe(false);
    expect(m.next).toBe("write the tests");
    expect(m.clean).toBe("Part 1 done.");
  });

  test("plain text has no markers and stays untouched", () => {
    const m = parseAutoMarkers("just a normal reply\nsecond line");
    expect(m).toEqual({ done: false, next: undefined, clean: "just a normal reply\nsecond line" });
  });
});

describe("createMarkerFilter", () => {
  function run(chunks: string[]): string {
    let shown = "";
    const f = createMarkerFilter((t) => (shown += t));
    for (const c of chunks) f.push(c);
    f.flush();
    return shown;
  }

  test("plain text streams through unchanged", () => {
    expect(run(["hello ", "world\n", "next"])).toBe("hello world\nnext");
  });

  test("hides a DONE marker split across chunks or wrapped in bold", () => {
    expect(run(["All done.\n**AUTONOM", "OUS_DONE**", "\n"])).toBe("All done.\n");
    expect(run(["All done.\nAUTO", "NOMOUS_DONE"])).toBe("All done.\n");
  });

  test("hides a CONTINUE marker and the rest of its line but keeps the line break", () => {
    expect(run(["Part 1 done. AUTO", "NOMOUS_CONTINUE: write tests", "\nstill shown"])).toBe("Part 1 done.\nstill shown");
  });

  test("releases held text that only looked like the start of a marker", () => {
    expect(run(["use AUTO", "MATIC mode"])).toBe("use AUTOMATIC mode");
    expect(run(["ends with AUTO"])).toBe("ends with AUTO");
    expect(run(["keep **bold** text"])).toBe("keep **bold** text");
  });
});

describe("parseAutoArgs / tokenizeAutoArgs", () => {
  test("defaults and bare-word goal", () => {
    const p = parseAutoArgs(["fix", "the", "tests"]);
    expect(p.error).toBeUndefined();
    expect(p.goal).toBe("fix the tests");
    expect(p.flags.maxIterations).toBe(10);
    expect(p.flags.maxMinutes).toBe(60);
    expect(p.flags.doneWhen).toBeUndefined();
    expect(p.flags.approveAsks).toBe(false);
    expect(p.flags.detach).toBe(false);
  });

  test("parses value flags, inline = and boolean flags", () => {
    const p = parseAutoArgs([
      "--done-when",
      "npm test",
      "--max-iterations=4",
      "--max-minutes",
      "2.5",
      "--max-steps",
      "7",
      "--log",
      "run.log",
      "--detach",
      "--approve-asks",
      "--allow-destructive",
      "--allow-network",
      "ship it",
    ]);
    expect(p.error).toBeUndefined();
    expect(p.flags.doneWhen).toBe("npm test");
    expect(p.flags.maxIterations).toBe(4);
    expect(p.flags.maxMinutes).toBe(2.5);
    expect(p.flags.maxStepsPerTurn).toBe(7);
    expect(p.flags.log).toBe("run.log");
    expect(p.flags.detach).toBe(true);
    expect(p.flags.approveAsks).toBe(true);
    expect(p.flags.allowDestructive).toBe(true);
    expect(p.flags.allowNetwork).toBe(true);
    expect(p.goal).toBe("ship it");
  });

  test("passes through global CLI flags instead of rejecting them", () => {
    const g = parseAutoArgs(["--no-mcp", "--cwd", "some/dir", "--provider=groq", "--sandbox", "--trace", "t.jsonl", "goal here"]);
    expect(g.error).toBeUndefined();
    expect(g.goal).toBe("goal here");
    expect(g.flags.maxIterations).toBe(10);
  });

  test("rejects bad numbers, unknown options and a missing goal", () => {
    expect(parseAutoArgs(["--max-iterations", "0", "g"]).error).toContain("--max-iterations");
    expect(parseAutoArgs(["--max-minutes", "-1", "g"]).error).toContain("--max-minutes");
    expect(parseAutoArgs(["--done-when"]).error).toContain("needs a value");
    expect(parseAutoArgs(["--wat", "g"]).error).toContain("unknown option --wat");
    expect(parseAutoArgs(["--max-iterations", "3"]).error).toContain("no goal");
    expect(parseAutoArgs(["--help"]).flags.help).toBe(true);
  });

  test("tokenizer keeps quoted commands as one argument", () => {
    const argv = tokenizeAutoArgs(`--done-when "npm test -- --watch=false" --max-minutes 5 'fix "it"'`);
    expect(argv).toEqual(["--done-when", "npm test -- --watch=false", "--max-minutes", "5", 'fix "it"']);
    const p = parseAutoArgs(argv);
    expect(p.flags.doneWhen).toBe("npm test -- --watch=false");
    expect(p.goal).toBe('fix "it"');
  });
});

describe("runAutonomousLoop", () => {
  test("stops as done when the model emits AUTONOMOUS_DONE", async () => {
    const { provider } = scripted([{ text: "All done, tests pass.\nAUTONOMOUS_DONE" }]);
    const res = await runAutonomousLoop(deps(provider), { goal: "do the thing" });
    expect(res.status).toBe("done");
    expect(res.iterations.length).toBe(1);
    expect(res.iterations[0].outcome).toBe("done");
    expect(res.finalText).toBe("All done, tests pass.");
    expect(res.messages[0]).toEqual({ role: "user", content: "do the thing" });
    expect(res.messages[res.messages.length - 1].role).toBe("assistant");
  });

  test("plain stop is nudged once, then accepted when the model repeats the stop", async () => {
    const { provider, calls } = scripted([{ text: "first answer" }, { text: "second answer, still no marker" }]);
    const res = await runAutonomousLoop(deps(provider), { goal: "g" });
    expect(res.status).toBe("done");
    expect(res.iterations.map((i) => i.outcome)).toEqual(["plain_stop", "plain_stop"]);
    expect(res.reason).toContain("confirmation nudge");
    expect(calls.length).toBe(2);
    expect(JSON.stringify(calls[1].messages)).toContain("stopped without a control marker");
    expect(res.finalText).toBe("second answer, still no marker");
  });

  test("plain stop followed by a DONE reply ends as done", async () => {
    const { provider, calls } = scripted([{ text: "I think it's finished" }, { text: "Confirmed.\nAUTONOMOUS_DONE" }]);
    const res = await runAutonomousLoop(deps(provider), { goal: "g" });
    expect(res.status).toBe("done");
    expect(res.iterations.map((i) => i.outcome)).toEqual(["plain_stop", "done"]);
    expect(calls.length).toBe(2);
  });

  test("AUTONOMOUS_CONTINUE: <next> seeds the next turn's nudge", async () => {
    const { provider, calls } = scripted([
      { text: `Phase 1 done.\n${AUTONOMOUS_CONTINUE}: implement phase 2` },
      { text: `Phase 2 done.\n${AUTONOMOUS_DONE}` },
    ]);
    const res = await runAutonomousLoop(deps(provider), { goal: "two phases" });
    expect(res.status).toBe("done");
    expect(res.iterations.map((i) => i.outcome)).toEqual(["continue", "done"]);
    expect(JSON.stringify(calls[1].messages)).toContain("Your next step: implement phase 2");
    expect(res.finalText).toBe("Phase 2 done.");
  });

  test("a per-turn step limit is continued in the next iteration instead of ending the run", async () => {
    probeRuns = 0;
    const { provider, calls } = scripted([
      { text: "", toolCalls: [{ id: "c1", name: "auto_probe", arguments: "{}" }], finishReason: "tool_calls" },
      { text: `Finished after the tool.\n${AUTONOMOUS_DONE}` },
    ]);
    const res = await runAutonomousLoop(deps(provider), { goal: "use the probe", maxStepsPerTurn: 1 });
    expect(res.status).toBe("done");
    expect(res.iterations.map((i) => i.outcome)).toEqual(["hit_limit", "done"]);
    expect(res.iterations[0].finishReason).toBe("max_steps");
    expect(probeRuns).toBe(1);
    expect(res.toolCalls).toBe(1);
    expect(res.steps).toBe(2);
    expect(calls.length).toBe(2);
    expect(JSON.stringify(calls[1].messages)).toContain("per-turn step limit");
  });

  test("repeated step-limit hits escalate to a stop-calling-tools nudge, then a text reply finishes the run", async () => {
    probeRuns = 0;
    const toolCall = { id: "c1", name: "auto_probe", arguments: "{}" };
    const { provider, calls } = scripted([
      { text: "", toolCalls: [toolCall], finishReason: "tool_calls" },
      { text: "", toolCalls: [toolCall], finishReason: "tool_calls" },
      { text: `All verified.\n${AUTONOMOUS_DONE}` },
    ]);
    const res = await runAutonomousLoop(deps(provider), { goal: "use the probe", maxStepsPerTurn: 1 });
    expect(res.status).toBe("done");
    expect(res.iterations.map((i) => i.outcome)).toEqual(["hit_limit", "hit_limit", "done"]);
    expect(JSON.stringify(calls[2].messages)).toContain("Your last 2 turns each ended");
    expect(res.finalText).toBe("All verified.");
  });

  test("done-when failure is fed back and the loop continues until the check passes", async () => {
    const cmd = "test -f done.flag && echo verifier-ok || { echo missing-flag >&2; exit 3; }";
    const { provider, calls } = scripted(
      [{ text: `Tried it.\n${AUTONOMOUS_DONE}` }, { text: `Fixed it for real.\n${AUTONOMOUS_DONE}` }],
      (n) => {
        if (n === 1) writeFileSync(join(dir, "done.flag"), "ok");
      },
    );
    const res = await runAutonomousLoop(deps(provider), { goal: "create done.flag", doneWhen: cmd });
    expect(res.status).toBe("verified");
    expect(res.iterations.map((i) => i.outcome)).toEqual(["verifier_failed", "verified"]);
    expect(res.verifications.length).toBe(2);
    expect(res.verifications[0].passed).toBe(false);
    expect(res.verifications[0].exitCode).toBe(3);
    expect(res.verifications[0].output).toContain("missing-flag");
    expect(res.verifications[1].passed).toBe(true);
    expect(res.verifications[1].exitCode).toBe(0);
    const secondCall = JSON.stringify(calls[1].messages);
    expect(secondCall).toContain("Completion check failed");
    expect(secondCall).toContain("missing-flag");
    expect(secondCall).toContain("exited with code 3");
    expect(res.finalText).toBe("Fixed it for real.");
  });

  test("done-when also runs on a plain stop (no marker) and verifies it", async () => {
    writeFileSync(join(dir, "done.flag"), "ok");
    const { provider } = scripted([{ text: "I believe it is done" }]);
    const res = await runAutonomousLoop(deps(provider), {
      goal: "g",
      doneWhen: "test -f done.flag",
    });
    expect(res.status).toBe("verified");
    expect(res.iterations.length).toBe(1);
    expect(res.iterations[0].outcome).toBe("verified");
  });

  test("max iterations stops a model that keeps continuing", async () => {
    const { provider, calls } = scripted([{ text: `${AUTONOMOUS_CONTINUE}: again` }]);
    const res = await runAutonomousLoop(deps(provider), { goal: "loop forever", maxIterations: 2 });
    expect(res.status).toBe("max_iterations");
    expect(res.iterations.length).toBe(2);
    expect(calls.length).toBe(2);
    expect(res.reason).toContain("iteration budget (2)");
  });

  test("an already-aborted signal returns aborted without calling the model", async () => {
    const ac = new AbortController();
    ac.abort();
    const { provider, calls } = scripted([{ text: AUTONOMOUS_DONE }]);
    const res = await runAutonomousLoop(deps(provider, { signal: ac.signal }), { goal: "g" });
    expect(res.status).toBe("aborted");
    expect(res.iterations.length).toBe(0);
    expect(calls.length).toBe(0);
  });

  test("a router failure comes back as an error result instead of throwing", async () => {
    const provider: FakeProvider = { streamChat: async () => ({ text: "", toolCalls: [], finishReason: "stop" }) };
    const d: AutoRunDeps = {
      ...deps(provider),
      router: {
        resolve: async () => {
          throw new Error("no provider configured");
        },
        fallbackSide: () => null,
      } as any,
    };
    const res = await runAutonomousLoop(d, { goal: "g" });
    expect(res.status).toBe("error");
    expect(res.reason).toContain("no provider configured");
  });

  test("maxCostUsd with unknown pricing stops as cost_unknown", async () => {
    const { provider } = scripted([{ text: "hello" }]);
    const res = await runAutonomousLoop(deps(provider, { config: { systemPrompt: "sys", maxCostUsd: 5 } as any }), { goal: "g" });
    expect(res.status).toBe("cost_unknown");
    expect(res.iterations[0].outcome).toBe("cost_unknown");
  });

  test("permission ask is refused unattended by default, and allowed with approveAsks", async () => {
    const toolCall = { id: "c1", name: "bash", arguments: JSON.stringify({ command: "rm -rf auto-nonexistent-dir" }) };
    const perms = { permissions: { destructive: "ask" as const, filesystem: "workspace" as const } };

    const denied = scripted([{ text: "", toolCalls: [toolCall], finishReason: "tool_calls" }, { text: `Could not remove it.\n${AUTONOMOUS_DONE}` }]);
    const notices: string[] = [];
    const res1 = await runAutonomousLoop(deps(denied.provider, { permissions: perms }), {
      goal: "remove the dir",
      onNotice: (t) => notices.push(t),
    });
    expect(res1.status).toBe("done");
    expect(notices.some((n) => n.includes("refused bash"))).toBe(true);
    const toolMsg = denied.calls[1].messages.find((m: any) => m.role === "tool");
    expect(String(toolMsg?.content ?? "")).toContain("declined to run bash");

    // With approveAsks the consent marker is handed through and the tool runs.
    writeFileSync(join(dir, "victim.txt"), "x");
    const allowed = scripted([
      { text: "", toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: "rm -f victim.txt" }) }], finishReason: "tool_calls" },
      { text: `Removed it.\n${AUTONOMOUS_DONE}` },
    ]);
    const res2 = await runAutonomousLoop(deps(allowed.provider, { permissions: perms }), { goal: "remove the file", approveAsks: true });
    expect(res2.status).toBe("done");
    expect(res2.toolCalls).toBe(1);
    const allowedToolMsg = allowed.calls[1].messages.find((m: any) => m.role === "tool");
    expect(String(allowedToolMsg?.content ?? "")).not.toContain("declined to run bash");
    expect(existsSync(join(dir, "victim.txt"))).toBe(false);
  });
});
