import { ContextTooLargeError, RateLimitError, type ChatOptions, type ChatChunk, type StreamResult, type ToolCall, type LLMProvider, type ProviderConfig, type TokenUsage } from "../types";
import { withTimeout, LLMTimeoutError, type TimeoutSpec } from "../timeout";
import { isTransientRateLimit, isLongRateLimitWindow, parseRetryAfter, sleepAbortable } from "../retry";

export class OpenAICompatibleProvider implements LLMProvider {
  constructor(private config: ProviderConfig) {}

  async streamChat(options: ChatOptions, onChunk: (chunk: ChatChunk) => void): Promise<StreamResult> {
    const key = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : undefined;
    if (this.config.apiKeyEnv && !key) {
      throw new Error(`Missing ${this.config.apiKeyEnv} env var — set it to use this provider`);
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (key) headers["Authorization"] = `Bearer ${key}`;

    const body: Record<string, unknown> = {
      model: options.model,
      messages: options.messages.map((m) => {
        // Some providers reject `content: null` on assistant messages that only
        // carry tool_calls; empty string is valid and reads as "no text".
        const msg: Record<string, unknown> = {
          role: m.role,
          content: m.content ?? (m.role === "assistant" ? "" : null),
        };
        if (m.images && m.images.length && m.role === "user") {
          msg.content = [
            { type: "text", text: m.content ?? "" },
            ...m.images.map((url) => ({ type: "image_url", image_url: { url } })),
          ];
        }
        if (m.tool_calls && m.tool_calls.length) {
          msg.tool_calls = m.tool_calls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments || "" },
          }));
        }
        if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
        if (m.name) msg.name = m.name;
        return msg;
      }),
      stream: true,
    };
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.max_tokens !== undefined) body.max_tokens = options.max_tokens;
    if (options.tools && options.tools.length) body.tools = options.tools;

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
          const res = await fetch(`${this.config.baseURL.replace(/\/+$/, "")}/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
          });
          if (isTransientRateLimit(res.status)) {
            const text = await res.text().catch(() => "");
            // A quota window measured in minutes-to-hours (daily/hourly token
            // caps) cannot be out-slept by in-process retries: fail fast with
            // a typed error so the caller can fail over to another provider.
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
            if (res.status === 413 || /(context_length|context length|too large|prompt too long|maximum context)/i.test(text)) {
              throw new ContextTooLargeError(res.status, `Context too large (HTTP ${res.status}): ${text.slice(0, 500)}`);
            }
            throw new Error(`LLM request failed (${res.status}): ${text.slice(0, 500)}`);
          }
          markData();
          if (!res.ok || !res.body) {
            const text = await res.text().catch(() => "");
            throw new Error(`LLM request failed (${res.status}): ${text.slice(0, 500)}`);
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
    let reasoning = "";
    let usage: TokenUsage | undefined;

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
      const delta = json.choices?.[0]?.delta;
      finishReason = json.choices?.[0]?.finish_reason ?? finishReason;
      // Usage normally rides along on the final chunk. It was being read off the
      // SSE object and dropped on the floor, which is the whole reason cost
      // tracking had nothing to track: every turn looked like it cost nothing.
      const u = json.usage;
      if (u) {
        usage = {
          promptTokens: u.prompt_tokens ?? usage?.promptTokens,
          completionTokens: u.completion_tokens ?? usage?.completionTokens,
          reasoningTokens:
            u.completion_tokens_details?.reasoning_tokens ??
            usage?.reasoningTokens,
        };
        onChunk({ content: "", usage });
      }
      if (!delta) return;

      if (delta.content) {
        text += delta.content;
        onChunk({ content: delta.content });
      }

      const reason = delta.reasoning_content ?? delta.reasoning;
      if (reason) {
        reasoning += reason;
        onChunk({ content: "", reasoning: reason });
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          while (toolCalls.length <= idx) toolCalls.push({ id: "", name: "", arguments: "" });
          const current = toolCalls[idx];
          if (tc.id && !current.id) current.id = tc.id;
          if (tc.function?.name && !current.name) current.name = tc.function.name;
          if (tc.function?.arguments) current.arguments += tc.function.arguments;
        }
        onChunk({
          content: "",
          tool_calls: [...toolCalls].map((c) => ({ ...c })),
        });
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

    const rest = buffer.trim();
    if (rest) processLine(rest);

    return { text, toolCalls, finishReason, reasoning: reasoning || undefined, usage };
  }
}
