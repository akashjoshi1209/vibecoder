import { ContextTooLargeError, RateLimitError, type ChatOptions, type ChatChunk, type StreamResult, type ToolCall, type LLMProvider, type ProviderConfig, type TokenUsage } from "../types";
import { withTimeout, LLMTimeoutError, type TimeoutSpec } from "../timeout";
import { isTransientRateLimit, isLongRateLimitWindow, parseRetryAfter, sleepAbortable } from "../retry";
import { parseToolArguments } from "../args";

function parseDataUrl(url: string): { mediaType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!m) return null;
  return { mediaType: m[1], data: m[2] };
}

export function mapToAnthropic(messages: ChatOptions["messages"]): any[] {  const out: any[] = [];
  // Anthropic requires user/assistant roles to alternate. Compaction digests,
  // hoisted first-user messages and trimmed tails all produce consecutive
  // same-role turns, which the API rejects with a 400. Merge them, keeping
  // tool_result blocks ahead of any text in a user turn (the API requires
  // tool results to lead the message that answers an assistant tool_use).
  const append = (role: string, blocks: any[], toolResults = false): void => {
    const last = out[out.length - 1];
    if (last && last.role === role) {
      if (toolResults && role === "user") {
        const firstText = last.content.findIndex((b: any) => b.type !== "tool_result");
        last.content.splice(firstText === -1 ? last.content.length : firstText, 0, ...blocks);
      } else {
        last.content.push(...blocks);
      }
      return;
    }
    out.push({ role, content: [...blocks] });
  };

  for (const m of messages) {
    if (m.role === "tool") {
      // Anthropic requires all tool_result blocks for one assistant turn to be
      // grouped in a SINGLE user message. Consecutive tool messages are merged.
      append(
        "user",
        [{ type: "tool_result" as const, tool_use_id: m.tool_call_id, content: m.content ?? "" }],
        true,
      );
      continue;
    }

    const content: any[] = [];
    if (m.images && m.images.length) {
      for (const url of m.images) {
        const parsed = parseDataUrl(url);
        if (parsed) content.push({ type: "image", source: { type: "base64", media_type: parsed.mediaType, data: parsed.data } });
      }
    }
    if (m.content) content.push({ type: "text", text: m.content });
    if (m.tool_calls && m.tool_calls.length) {
      for (const tc of m.tool_calls) {
        content.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: parseToolArguments(tc.arguments),
        });
      }
    }
    // A persisted assistant message may have neither text nor tool calls;
    // Anthropic rejects an empty content array, so emit a placeholder block.
    if (content.length === 0) content.push({ type: "text", text: "" });
    append(m.role, content);
  }

  return out;
}

export class AnthropicProvider implements LLMProvider {
  constructor(private config: ProviderConfig) {}

  async streamChat(options: ChatOptions, onChunk: (chunk: ChatChunk) => void): Promise<StreamResult> {
    const key = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : undefined;
    if (!key) throw new Error(`Missing API key for Anthropic (set ${this.config.apiKeyEnv})`);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    };

    const system = options.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content ?? "")
      .join("\n");

    const body: any = {
      model: options.model,
      max_tokens: options.max_tokens ?? 4096,
      stream: true,
      messages: mapToAnthropic(options.messages.filter((m) => m.role !== "system")),
    };
    if (system) body.system = system;
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.tools && options.tools.length) {
      body.tools = options.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }));
    }

    let timedOut: LLMTimeoutError | null = null;
    const timeoutOpts: TimeoutSpec = {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      idleMs: options.timeoutIdleMs ?? this.config.timeoutIdleMs,
      onTimeout: (e) => (timedOut = e),
    };
    try {
      return await withTimeout(timeoutOpts, async (signal, markData) => {
        const maxAttempts = (this.config.maxRateLimitRetries ?? 2) + 1;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const res = await fetch(`${this.config.baseURL.replace(/\/+$/, "")}/messages`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
          });
          if (isTransientRateLimit(res.status)) {
            const text = await res.text().catch(() => "");
            // Same fail-fast as the OpenAI-compatible provider: a quota window
            // measured in minutes-to-hours is hopeless to out-sleep.
            if (res.status === 429 && isLongRateLimitWindow(text)) {
              throw new RateLimitError(res.status, `Rate limited (HTTP ${res.status}): ${text.slice(0, 400)}`, true);
            }
            if (attempt === maxAttempts - 1) {
              throw new Error(`Rate limited (HTTP ${res.status}) after ${maxAttempts} attempts: ${text.slice(0, 400)}`);
            }
            await sleepAbortable(parseRetryAfter(res, text), signal);
            markData();
            continue;
          }
          if (res.status === 413 || res.status === 400) {
            const text = await res.text().catch(() => "");
            if (res.status === 413 || /(prompt_too_long|request_too_large|too_many_tokens|maximum context|too long)/i.test(text)) {
              throw new ContextTooLargeError(res.status, `Context too large (HTTP ${res.status}): ${text.slice(0, 500)}`);
            }
            throw new Error(`Anthropic request failed (${res.status}): ${text.slice(0, 500)}`);
          }
          markData();
          if (!res.ok || !res.body) {
            const text = await res.text().catch(() => "");
            throw new Error(`Anthropic request failed (${res.status}): ${text.slice(0, 500)}`);
          }
          return this.parseSSE(res.body, onChunk, markData);
        }
        throw new Error("unreachable");
      });
    } catch (err) {
      if (timedOut) throw timedOut;
      throw err;
    }
  }

  private async parseSSE(
    body: ReadableStream<Uint8Array>,
    onChunk: (chunk: ChatChunk) => void,
    onData?: () => void,
  ): Promise<StreamResult> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    const toolCalls: ToolCall[] = [];
    let finishReason: string | null = null;
    let currentTool: { id: string; name: string; startIdx: number; args: string } | null = null;
    let usage: TokenUsage | undefined;

    const flushTool = () => {
      if (!currentTool) return;
      toolCalls.push({
        id: currentTool.id,
        name: currentTool.name,
        arguments: currentTool.args || "{}",
      });
      currentTool = null;
    };

    const processLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      const type = json.type;
      if (type === "message_delta") {
        finishReason = json.delta?.stop_reason ?? finishReason;
        const u = json.usage;
        if (u) {
          usage = {
            promptTokens: usage?.promptTokens,
            completionTokens: u.output_tokens ?? usage?.completionTokens,
          };
          onChunk({ content: "", usage });
        }
      } else if (type === "content_block_start") {
        if (json.content_block?.type === "tool_use") {
          flushTool();
          currentTool = {
            id: json.content_block.id,
            name: json.content_block.name,
            startIdx: toolCalls.length,
            args: "",
          };
        }
      } else if (type === "content_block_delta") {
        const delta = json.delta;
        if (delta?.type === "text_delta") {
          text += delta.text;
          onChunk({ content: delta.text ?? "" });
        } else if (delta?.type === "input_json_delta" && currentTool) {
          currentTool.args += delta.partial_json ?? "";
        }
      } else if (type === "content_block_stop") {
        flushTool();
      } else if (type === "message_start") {
        const u = json.message?.usage;
        if (u) {
          usage = {
            promptTokens:
              (u.input_tokens ?? 0) +
              (u.cache_creation_input_tokens ?? 0) +
              (u.cache_read_input_tokens ?? 0),
            completionTokens: usage?.completionTokens,
          };
          onChunk({ content: "", usage });
        }
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      onData?.();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) processLine(trimmed);
      }
    }
    flushTool();
    if (toolCalls.length) onChunk({ content: "", tool_calls: toolCalls.map((c) => ({ ...c })) });
    return { text, toolCalls, finishReason, usage };
  }
}
