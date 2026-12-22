import { ContextTooLargeError, type ChatOptions, type ChatChunk, type StreamResult, type ToolCall, type LLMProvider, type ProviderConfig, type TokenUsage } from "../types";
import { withTimeout, LLMTimeoutError } from "../timeout";

export const DEFAULT_OLLAMA_CONTEXT_LENGTH = 16384;

function contextLengthOrDefault(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_OLLAMA_CONTEXT_LENGTH;
}

export class OllamaProvider implements LLMProvider {
  constructor(private config: ProviderConfig) {}

  async streamChat(options: ChatOptions, onChunk: (chunk: ChatChunk) => void): Promise<StreamResult> {
    const base = this.config.baseURL.replace(/\/+$/, "");
    const url = base.endsWith("/v1") ? base.slice(0, -3) + "/api/chat" : base + "/api/chat";

    const messages = options.messages.map((m) => {
      const msg: Record<string, unknown> = {
        role: m.role,
        content: m.content ?? (m.role === "assistant" ? "" : ""),
      };
      if (m.images && m.images.length && m.role === "user") {
        msg.images = m.images.map((u) => u.replace(/^data:[^;,]+;base64,/, ""));
      }
      if (m.role === "assistant" && m.tool_calls && m.tool_calls.length) {
        msg.tool_calls = m.tool_calls.map((tc) => {
          let args: unknown = {};
          try {
            args = tc.arguments ? JSON.parse(tc.arguments) : {};
          } catch {
            args = tc.arguments ?? {};
          }
          return { function: { name: tc.name, arguments: args } };
        });
      }
      return msg;
    });

    const body: Record<string, unknown> = {
      model: options.model,
      messages,
      stream: true,
      think: false,
    };
    const opts: Record<string, unknown> = {
      // Ollama loads a model with a 4096-token window unless num_ctx is sent,
      // and the agent's system prompt + tool schemas alone exceed that.
      num_ctx: contextLengthOrDefault(this.config.contextLength),
    };
    if (options.temperature !== undefined) opts.temperature = options.temperature;
    if (options.max_tokens !== undefined) opts.num_predict = options.max_tokens;
    body.options = opts;
    if (options.tools && options.tools.length) body.tools = options.tools;

    let timedOut: LLMTimeoutError | null = null;
    const timeoutOpts = {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      idleMs: options.timeoutIdleMs ?? this.config.timeoutIdleMs,
      onTimeout: (e: LLMTimeoutError) => (timedOut = e),
    };

    try {
      return await withTimeout(timeoutOpts, async (signal, markData) => {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        });
        markData();
        if (res.status === 413 || res.status === 400) {
          const text = await res.text().catch(() => "");
          if (res.status === 413 || /(context_length|context length|too large|prompt too long|maximum context)/i.test(text)) {
            throw new ContextTooLargeError(res.status, `Context too large (HTTP ${res.status}): ${text.slice(0, 500)}`);
          }
          throw new Error(`LLM request failed (${res.status}): ${text.slice(0, 500)}`);
        }
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => "");
          throw new Error(`LLM request failed (${res.status}): ${text.slice(0, 500)}`);
        }
        return await this.parseNDJSON(res.body, onChunk, markData);
      });
    } catch (err) {
      if (timedOut) throw timedOut;
      throw err;
    }
  }

  private async parseNDJSON(
    body: ReadableStream<Uint8Array>,
    onChunk: (chunk: ChatChunk) => void,
    markData: () => void,
  ): Promise<StreamResult> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let reasoning = "";
    const toolCalls: ToolCall[] = [];
    let finishReason: string | null = null;
    let usage: TokenUsage | undefined;

    const processLine = (line: string) => {
      if (!line.trim()) return;
      let json: any;
      try {
        json = JSON.parse(line);
      } catch {
        return;
      }
      const msg = json.message;
      if (msg?.content) {
        text += msg.content;
        onChunk({ content: msg.content });
      }
      const reason = msg?.thinking;
      if (reason) {
        reasoning += reason;
        onChunk({ content: "", reasoning: reason });
      }
      if (msg?.tool_calls) {
        for (const tc of msg.tool_calls) {
          const fn = tc.function ?? {};
          const name = fn.name ?? "";
          const args = fn.arguments;
          const argsStr = typeof args === "string" ? args : JSON.stringify(args ?? {});
          let existing = toolCalls.find((c) => c.name === name && (c.arguments === argsStr || c.arguments === "" || c.arguments === "{}"));
          if (!existing) {
            existing = { id: `ollama_tc_${toolCalls.length}`, name, arguments: argsStr };
            toolCalls.push(existing);
          } else {
            if (argsStr && argsStr !== "{}" && (existing.arguments === "" || existing.arguments === "{}")) {
              existing.arguments = argsStr;
            }
          }
        }
        onChunk({ content: "", tool_calls: [...toolCalls].map((c) => ({ ...c })) });
      }
      if (json.done) {
        finishReason = json.done_reason ?? "stop";
        usage = {
          promptTokens: json.prompt_eval_count ?? usage?.promptTokens,
          completionTokens: json.eval_count ?? usage?.completionTokens,
        };
        onChunk({ content: "", usage });
      }
      markData();
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line.trim());
      }
    }
    const rest = buffer.trim();
    if (rest) processLine(rest);

    return { text, toolCalls, finishReason, reasoning: reasoning || undefined, usage };
  }
}
