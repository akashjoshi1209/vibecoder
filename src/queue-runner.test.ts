// Persistent task execution: tasks survive restarts, keep partial state when
// recovered or cancelled, and store their final outcome (text, logs, duration,
// tool summary) on the task record.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cancelTask,
  claimTask,
  deleteTask,
  enqueueTask,
  listTasks,
  loadTask,
  nextQueued,
  queueFile,
  resetQueueRoot,
  resetStale,
} from "./queue";
import { drainQueue, runQueuedTask, type QueueRunnerDeps } from "./queue-runner";
import { registerTool, type ToolContext } from "./tools/registry";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vc-queue-runner-"));
  process.env.VIBECODER_SESSION_DIR = dir;
  delete process.env.VIBECODER_CONFIG;
  resetQueueRoot();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VIBECODER_SESSION_DIR;
  delete process.env.VIBECODER_CONFIG;
  resetQueueRoot();
});

registerTool({
  definition: {
    type: "function",
    function: { name: "queue_probe", description: "probe", parameters: { type: "object", properties: {} } },
  },
  async run(): Promise<string> {
    return "probe ok";
  },
});

let hangStarted: () => void = () => {};
registerTool({
  definition: {
    type: "function",
    function: { name: "queue_hang", description: "waits until aborted", parameters: { type: "object", properties: {} } },
  },
  async run(_args, ctx: ToolContext): Promise<string> {
    hangStarted();
    return new Promise<string>((resolve) => {
      if (ctx.signal?.aborted) return resolve("aborted-in-tool");
      ctx.signal?.addEventListener("abort", () => resolve("aborted-in-tool"), { once: true });
    });
  },
});

type FakeProvider = { streamChat: (opts: any, onChunk?: (c: any) => void) => Promise<any> };

function deps(provider: FakeProvider, over: Partial<QueueRunnerDeps> = {}): QueueRunnerDeps {
  return {
    config: { systemPrompt: "sys" } as any,
    router: {
      resolve: async () => ({ provider, model: "stub/model", providerName: "stub" }),
      fallbackSide: () => null,
    } as any,
    ...over,
  };
}

function enqueue(message = "do the thing") {
  return enqueueTask({ userMessage: message, cwd: dir, sessionId: "sess-1", systemPrompt: "sys" });
}

const okProvider = (text = "all done"): FakeProvider => ({
  streamChat: async () => ({ text, toolCalls: [], finishReason: "stop" }),
});

describe("runQueuedTask — persistent results", () => {
  test("stores finalText, executionLogs, durationMs and toolCallSummary on success", async () => {
    let calls = 0;
    const provider: FakeProvider = {
      streamChat: async () => {
        if (calls++ === 0) {
          return { text: "", toolCalls: [{ id: "c1", name: "queue_probe", arguments: "{}" }], finishReason: "tool_calls" };
        }
        return { text: "all done", toolCalls: [], finishReason: "stop" };
      },
    };
    const task = enqueue();
    const res = await runQueuedTask(task, deps(provider));
    expect(res?.status).toBe("done");
    resetQueueRoot(); // re-read from disk
    const stored = loadTask(task.id)!;
    expect(stored.status).toBe("done");
    expect(stored.result).toBe("all done");
    expect(stored.finalText).toBe("all done");
    expect(stored.toolCallSummary).toBe("queue_probe×1");
    expect(stored.durationMs).toBeGreaterThanOrEqual(0);
    expect(stored.completedAt).toBeGreaterThan(0);
    expect(stored.executionLogs?.some((l) => l.includes(`▶ [${task.id}]`))).toBe(true);
    expect(stored.executionLogs?.some((l) => l.includes("⚡ queue_probe"))).toBe(true);
  });

  test("drains queued tasks persisted before a restart", async () => {
    const a = enqueue("first");
    const b = enqueue("second");
    resetQueueRoot(); // simulate a fresh process reading queue.json from disk
    const logs: string[] = [];
    const { ran, failed } = await drainQueue(deps(okProvider("ok"), { onLog: (l) => logs.push(l) }));
    expect(ran).toBe(2);
    expect(failed).toBe(0);
    const done = listTasks("done");
    expect(done.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
    for (const t of done) {
      expect(t.finalText).toBe("ok");
      expect(t.result).toBe("ok");
      expect(typeof t.durationMs).toBe("number");
      expect(t.toolCallSummary).toBe("no tool calls");
      expect(t.executionLogs?.length).toBeGreaterThan(0);
    }
    expect(nextQueued()).toBeNull();
  });

  test("failed first attempt schedules a retry with preserved logs", async () => {
    const failing: FakeProvider = {
      streamChat: async () => {
        throw new Error("temporary outage");
      },
    };
    const task = enqueue();
    const res = await runQueuedTask(task, deps(failing));
    expect(res?.status).toBe("failed");
    expect(res?.attempts).toBe(1);
    expect(res?.retryAfter).toBeGreaterThan(Date.now());
    expect(res?.executionLogs?.some((l) => l.includes("▶ ["))).toBe(true);
    expect(res?.durationMs).toBeGreaterThanOrEqual(0);
    // Backoff keeps it out of the queue until retryAfter.
    expect(nextQueued()).toBeNull();
  });

  test("stores error, logs and duration on permanent failure", async () => {
    const failing: FakeProvider = {
      streamChat: async () => {
        throw new Error("provider exploded");
      },
    };
    const task = enqueue();
    // Pretend four attempts already failed; this run is the fifth.
    const forged = { ...task, status: "running", runnerPid: 999999999, attempts: 4 };
    writeFileSync(queueFile(), JSON.stringify([forged], null, 2));
    resetQueueRoot();
    const res = await runQueuedTask(task, deps(failing));
    expect(res?.status).toBe("failed");
    expect(res?.attempts).toBe(5);
    expect(res?.error).toContain("provider exploded");
    expect(res?.failedAt).toBeGreaterThan(0);
    expect(res?.executionLogs?.length).toBeGreaterThan(0);
    expect(res?.durationMs).toBeGreaterThanOrEqual(0);
    resetQueueRoot();
    const stored = loadTask(task.id)!;
    expect(stored.status).toBe("failed");
    expect(stored.error).toContain("provider exploded");
    expect(stored.executionLogs?.length).toBeGreaterThan(0);
  });

  test("cancellation preserves partial state and stops the task for good", async () => {
    const started = new Promise<void>((r) => {
      hangStarted = r;
    });
    const provider: FakeProvider = {
      streamChat: async () => ({
        text: "",
        toolCalls: [{ id: "h1", name: "queue_hang", arguments: "{}" }],
        finishReason: "tool_calls",
      }),
    };
    const task = enqueue();
    const ac = new AbortController();
    const pending = runQueuedTask(task, deps(provider), ac.signal);
    await started;
    ac.abort();
    const res = await pending;
    expect(res?.status).toBe("cancelled");
    resetQueueRoot();
    const stored = loadTask(task.id)!;
    expect(stored.status).toBe("cancelled");
    expect(stored.cancelledAt).toBeGreaterThan(0);
    expect(stored.toolCallSummary).toBe("queue_hang×1");
    expect(stored.executionLogs?.some((l) => l.includes("⚡ queue_hang"))).toBe(true);
    expect(stored.durationMs).toBeGreaterThanOrEqual(0);
    // A cancelled task is never handed out, claimed, or resurrected again.
    expect(nextQueued()).toBeNull();
    expect(claimTask(task.id)).toBeNull();
    expect(resetStale()).toBe(0);
    expect(deleteTask(task.id)).toBe(true);
  });

  test("a cancelled queued task is skipped by the drainer", async () => {
    const skip = enqueue("skip me");
    const run = enqueue("run me");
    cancelTask(skip.id);
    const { ran, failed } = await drainQueue(deps(okProvider("ran")));
    expect(ran).toBe(1);
    expect(failed).toBe(0);
    expect(loadTask(run.id)?.status).toBe("done");
    expect(loadTask(skip.id)?.status).toBe("cancelled");
  });
});
