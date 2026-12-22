import { afterEach, describe, expect, test } from "bun:test";
import { runAgent } from "./loop";
import { clearHooks, configureHooks, registerHook, type HookLifecycle } from "../hooks";
import { registerTool, type ToolContext } from "../tools/registry";
import type { ChatChunk, ChatOptions, StreamResult } from "../llm/types";

registerTool({
  definition: {
    type: "function",
    function: { name: "hook_probe_tool", description: "probe", parameters: { type: "object", properties: { msg: { type: "string" } } } },
  },
  async run(args): Promise<string> {
    return `echo: ${args.msg ?? ""}`;
  },
});

afterEach(() => clearHooks());

function scriptedProvider(): (opts: ChatOptions, onChunk: (c: ChatChunk) => void) => Promise<StreamResult> {
  let call = 0;
  return async (_opts, onChunk) => {
    call++;
    if (call === 1) {
      return {
        text: "",
        toolCalls: [{ id: "call_1", name: "hook_probe_tool", arguments: '{"msg":"hi"}' }],
        finishReason: "tool_calls",
      };
    }
    onChunk({ content: "all done" });
    return { text: "all done", toolCalls: [], finishReason: "stop" };
  };
}

describe("runAgent hooks", () => {
  test("fires afterTool, afterStep, and onFinish with payloads", async () => {
    const events: HookLifecycle[] = [];
    registerHook((e) => {
      events.push(e);
    });
    const toolCtx: ToolContext = { cwd: "/tmp" };
    const res = await runAgent(
      {
        provider: scriptedProvider(),
        systemPrompt: "sys",
        model: "m",
        initialMessages: [{ role: "user", content: "go" }],
        toolCtx,
      },
      { maxSteps: 4 },
    );
    expect(res.finalText).toBe("all done");
    const afterTool = events.find((e) => e.kind === "afterTool");
    expect(afterTool && afterTool.kind === "afterTool" && afterTool.toolName).toBe("hook_probe_tool");
    expect(afterTool && afterTool.kind === "afterTool" && afterTool.toolResult).toBe("echo: hi");
    expect(events.some((e) => e.kind === "afterStep" && e.stepIndex === 1)).toBe(true);
    const onFinish = events.find((e) => e.kind === "onFinish");
    expect(onFinish && onFinish.kind === "onFinish" && onFinish.finishReason).toBe("stop");
  });

  test("a beforeTool hook exiting 2 blocks the tool and hands the reason back to the model", async () => {
    configureHooks({ beforeTool: [{ matcher: "^hook_probe_tool$", command: "echo nope-hook >&2; exit 2" }] });
    let secondCallMessages: ChatOptions["messages"] = [];
    let call = 0;
    const provider = async (opts: ChatOptions, onChunk: (c: ChatChunk) => void): Promise<StreamResult> => {
      call++;
      if (call === 1) {
        return {
          text: "",
          toolCalls: [{ id: "call_1", name: "hook_probe_tool", arguments: '{"msg":"hi"}' }],
          finishReason: "tool_calls",
        };
      }
      secondCallMessages = opts.messages;
      onChunk({ content: "understood" });
      return { text: "understood", toolCalls: [], finishReason: "stop" };
    };
    const res = await runAgent(
      {
        provider,
        systemPrompt: "sys",
        model: "m",
        initialMessages: [{ role: "user", content: "go" }],
        toolCtx: { cwd: process.cwd() },
      },
      { maxSteps: 4 },
    );
    expect(res.finalText).toBe("understood");
    const toolMsg = secondCallMessages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("BLOCKED by beforeTool hook: nope-hook");
    expect(toolMsg?.content).not.toContain("echo: hi");
  });
});
