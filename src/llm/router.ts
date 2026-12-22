// Model router: decides per user turn which of two endpoints handles the work.
//
//  - chat/light  (default fast/cheap model, e.g. groq/qwen) — conversation,
//    simple queries, small talk.
//  - heavy        (big reasoning/coding model, e.g. groq/gpt-oss-120b) —
//    coding, debugging, build tasks, complex reasoning.
//
// Decision per turn (strategy "hybrid", default):
//   1. Keyword rules classify the message fast (chat / heavy / ambiguous).
//   2. Ambiguous messages are handed to the cheap model for a one-word
//      CHAT vs HEAVY verdict (~1-3s extra) — unless the conversation is
//      already mid-task (sticky mode), in which case we stay heavy.
// Strategy "keyword" skips the classifier call and treats ambiguous as chat.
//
// The loop itself is unchanged: this resolves ONCE per user turn, before
// runAgent, and everything inside that turn runs on the chosen model.
import { createProvider, type RootConfig } from "./client";
import type { ChatOptions, Message, StreamResult, LLMProvider } from "./types";

export type RoutingMode = "auto" | "chat" | "heavy";
export type Classification = "chat" | "heavy" | "ambiguous";

export interface RoutingConfig {
  chatProvider: string;
  chatModel: string;
  heavyProvider: string;
  heavyModel: string;
  strategy: "keyword" | "hybrid";
  /** Per-side token budgets — when both models share the same API key (e.g. both on GROQ),
   *  these let each side pace independently against the combined rate limit. */
  heavyMaxInputTokens?: number;
  heavyMaxInputTokensPerMinute?: number;
  /** Local fallback used when the online providers are unreachable (offline chat/planning). */
  offlineProvider?: string;
  offlineModel?: string;
}

export interface RouteResult {
  provider: LLMProvider;
  providerName: string;
  model: string;
  /** Token budget to pass to the loop: set per-side from config (light model low,
   *  heavy model higher). Omitted when the side has no configured cap. */
  maxInputTokens?: number;
  maxInputTokensPerMinute?: number;
  /** True when the route resolved to the local offline fallback model. */
  offline?: boolean;
  /** Which routing side produced this route. Needed because chat and heavy can
   *  be pinned to the same model (--model / single-provider setups), where
   *  comparing provider+model alone would label every chat turn as heavy. */
  kind?: "chat" | "heavy";
}

const CLASSIFIER_SYSTEM =
  "You classify a user message into exactly one of two intents. Reply with exactly one word: CHAT or HEAVY.\n" +
  "- CHAT: casual conversation, greetings, small talk, simple factual questions, opinions, jokes, short yes/no.\n" +
  "- HEAVY: coding, writing/fixing/debugging software, file/terminal work, building something, analyze/design/complex reasoning.\n" +
  "Never output anything other than CHAT or HEAVY.";

// --- Keyword classification -------------------------------------------------

const RE_HEAVY_FENCE = /```|`[a-z]+\s*\n/;
const RE_HEAVY_IDIOM = /#include\s*[<"]|def\s+\w+\s*\(|function\s+\w+\s*\(|=>|\bconst\s+\w+\s*=\s*[\[{(]|\bpackage\s+\w+|\bimport\s+(static\s+)?[\w.]+/;
const RE_HEAVY_FILE = /\b[\w./\\-]+\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cpp|cxx|cc|c|h|hpp|cs|php|rb|sh|bash|zsh|json|ya?ml|toml|sql|css|scss|htm[l]?|md|txt|lock|env)\b/i;
const RE_HEAVY_COMMAND = /\b(fix|fixing|debug|debugging|debugger|refactor|rewrite|deploy|install|configure|compile|implement|implementing|migrate|optimize|optimise|build|develop|program|port|patch|patches)\b/i;
const RE_HEAVY_CREATE = /\b(write|create|make|add|modify|update|change|generate|clean|organize|set up|setup|help)\b.{0,60}\b(code|script|function|class|app|application|api|endpoint|service|module|program|project|file|repo|repository|tool|cli|command|server|database|db|bot|website|web ?site|page|component|widget|pipeline|workflow|config|config|schema|query|algorithm|structure|functionality|tests?)\b/i;
const RE_HEAVY_BUG = /\b(error|bug|exception|traceback|crash(es|ed|ing)?|fail|failed|failing|fails|null pointer|null reference|segfault|panic|undefined is not|syntax error|not working|doesn'?t work|does not work|won'?t run|won'?t compile|broken|deprecated)\b/i;
const RE_HEAVY_ANALYSIS = /\b(analy[sz]e|analy[sz]is|architect|architecture|algorithm|algorithms|complexity|concurrency|deadlock|race condition|big.?o)\b/i;
const RE_HEAVY_LANG_TASK = /\b(python|javascript|typescript|node(js)?|react|vue|svelte|rust|golang|go|c\+\+|java|php|ruby|docker|kubernetes|terraform|graphql|sql)\b.{0,80}\b(code|script|function|app|api|program|file|repo|fix|write|build|debug|implement|migrate|deploy|how do i|create|install|run)\b/i;
const RE_HEAVY_RUN = /^\s*[a-z0-9_-]+\s+(\-\S+\s+)*.*(--help|--version|-h\b)/i;
// Explicit tool requests must take the heavy route: chat turns are sent without
// tool schemas, so a model asked to "use todo_write" can only print the call as text.
const RE_HEAVY_TOOL = /\b(use|call|invoke|run)\s+(the\s+)?([a-z][a-z0-9]*_[a-z0-9_]+|[a-z0-9_]*\s*tools?)\b/i;

const RE_CHAT_GREETING = /^\s*(hi+|hey+|hello|yo|sup|wassup|howdy|hiya|good\s+(morning|afternoon|evening)|good day|hello there|hey there|hi there|howdy there)[!.,…]*\s*$/;
const RE_CHAT_SOCIAL = /\b(how are you|how'?s it going|what'?s up|are you there|you still there|how'?s your day)\b/;
const RE_CHAT_ACK = /^\s*(ok|okay|\bk+(ay)?\b|great|awesome|cool|perfect|nice|thanks|thank you|ty|thx|lol|haha|hehe|yes|yep|yeah|yup|sure|nope|no|good|fine|sounds good|got it|i see|understood|done|bye|goodbye|good night|see you|good morning|good afternoon|good evening)[\s!.,…]*$/;
const RE_CHAT_META = /\b(who are you|what are you|what model|what models|models\s+(do |would )?(you|u)\s+(have|got|support|run)|tell\s+me\s+.*models|l[ie]st\s*.*models|what can you do|what tools can you|how do you work)\b/;
const RE_CHAT_FACTUAL = /\b(what is|what'?s|who is|who'?s|when was|when is|where is|tell me about|define|meaning of|difference between|explain (the|it|this|why|how))\b/;

const HEAVY_RULES: RegExp[] = [
  RE_HEAVY_FENCE,
  RE_HEAVY_IDIOM,
  RE_HEAVY_FILE,
  RE_HEAVY_COMMAND,
  RE_HEAVY_CREATE,
  RE_HEAVY_BUG,
  RE_HEAVY_ANALYSIS,
  RE_HEAVY_LANG_TASK,
  RE_HEAVY_RUN,
  RE_HEAVY_TOOL,
];

const CHAT_RULES: RegExp[] = [RE_CHAT_GREETING, RE_CHAT_SOCIAL, RE_CHAT_ACK, RE_CHAT_META, RE_CHAT_FACTUAL];

/**
 * Pure keyword classifier. Heavy signals win over chat signals; everything else
 * is ambiguous (handled by the cheap-model fallback when strategy is "hybrid").
 */
export function classifyMessage(text: string): Classification {
  return classifyMessageWhy(text).intent;
}

/**
 * The classifier plus the reason for its verdict.
 *
 * Worth having because the rules are blunt and a misroute is otherwise
 * undiagnosable: RE_HEAVY_FILE matches any mention of `config.json` or `README`,
 * so "what does config.json mean" is classified heavy, and RE_HEAVY_COMMAND
 * matches the bare word "fix" inside "how do I fix my formatting". With only the
 * verdict, a user staring at the wrong model has nothing to look at; naming the
 * rule that fired turns that into a one-line answer.
 */
export function classifyMessageWhy(text: string): { intent: Classification; reason: string } {
  const t = (text ?? "").trim();
  if (!t) return { intent: "chat", reason: "empty message" };

  for (const re of HEAVY_RULES) {
    const m = re.exec(t);
    if (m) return { intent: "heavy", reason: `matched /${ruleLabel(re)}/ on "${truncate(m[0])}"` };
  }
  for (const re of CHAT_RULES) {
    const m = re.exec(t);
    if (m) return { intent: "chat", reason: `matched /${ruleLabel(re)}/ on "${truncate(m[0])}"` };
  }
  if (t.length > 300) {
    return { intent: "heavy", reason: `long message (${t.length} chars > 300)` };
  }
  return { intent: "ambiguous", reason: "no rule matched" };
}

function truncate(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 40 ? one.slice(0, 40) + "…" : one;
}

/** Models to pin for both routes when `--provider <name>` is passed without
 *  `--model`. A side keeps its configured model when it already lives on the
 *  chosen provider: `--provider groq` on a groq-routed config must not collapse
 *  the heavy route (gpt-oss-120b) onto the chat model (qwen3.8-27b). */
export function modelsForProvider(
  config: RootConfig,
  provider: string,
  fallback: string,
): { chat: string; heavy: string } {
  const routing = config.routing;
  const pick = (sideProvider?: string, sideModel?: string) =>
    sideProvider === provider && sideModel ? sideModel : fallback;
  return {
    chat: pick(routing?.chatProvider, routing?.chatModel),
    heavy: pick(routing?.heavyProvider, routing?.heavyModel),
  };
}

/** Stable short name for a rule, so reasons can be read without the source. */
const RULE_NAMES: Record<string, string> = {
  [RE_HEAVY_FENCE.source]: "code fence",
  [RE_HEAVY_IDIOM.source]: "code idiom",
  [RE_HEAVY_FILE.source]: "filename",
  [RE_HEAVY_COMMAND.source]: "task verb",
  [RE_HEAVY_CREATE.source]: "create-a-thing",
  [RE_HEAVY_BUG.source]: "bug/error words",
  [RE_HEAVY_ANALYSIS.source]: "analysis words",
  [RE_HEAVY_LANG_TASK.source]: "language + task",
  [RE_HEAVY_RUN.source]: "cli invocation",
  [RE_HEAVY_TOOL.source]: "explicit tool request",
  [RE_CHAT_GREETING.source]: "greeting",
  [RE_CHAT_SOCIAL.source]: "social",
  [RE_CHAT_ACK.source]: "acknowledgement",
  [RE_CHAT_META.source]: "meta about the assistant",
  [RE_CHAT_FACTUAL.source]: "short factual",
};

function ruleLabel(re: RegExp): string {
  return RULE_NAMES[re.source] ?? re.source.slice(0, 24);
}

// --- Router -----------------------------------------------------------------

export class ModelRouter {
  private chat: { provider: LLMProvider; providerName: string; model: string };
  private heavy: { provider: LLMProvider; providerName: string; model: string };
  private offline?: { provider: LLMProvider; providerName: string; model: string };
  private readonly strategy: "keyword" | "hybrid";
  private readonly chatMaxInputTokens?: number;
  private readonly chatMaxInputTokensPerMinute?: number;
  private readonly heavyMaxInputTokens?: number;
  private readonly heavyMaxInputTokensPerMinute?: number;
  private classifierOverride?: (text: string) => Promise<"chat" | "heavy">;

  constructor(
    private config: RootConfig,
    opts: {
      maxInputTokens?: number;
      maxInputTokensPerMinute?: number;
      /** Injectable one-word classifier for tests; defaults to a real cheap-model call. */
      classifier?: (text: string) => Promise<"chat" | "heavy">;
    } = {},
  ) {
    this.chatMaxInputTokens = opts.maxInputTokens;
    this.chatMaxInputTokensPerMinute = opts.maxInputTokensPerMinute;
    this.heavyMaxInputTokens = config.routing?.heavyMaxInputTokens;
    this.heavyMaxInputTokensPerMinute = config.routing?.heavyMaxInputTokensPerMinute;
    this.classifierOverride = opts.classifier;

    const routing = config.routing;
    const strategy = routing?.strategy ?? "hybrid";
    this.strategy = strategy === "keyword" ? "keyword" : "hybrid";

    const topName = config.provider;
    const topModel = config.model;
    const chatName = routing?.chatProvider ?? topName;
    const chatModel = routing?.chatModel ?? (chatName === topName ? topModel : config.providers[chatName]?.models[0] ?? topModel);
    const heavyName = routing?.heavyProvider ?? topName;
    const heavyModel = routing?.heavyModel ?? (heavyName === topName ? topModel : config.providers[heavyName]?.models[0] ?? topModel);

    this.chat = this.buildSide(chatName, chatModel);
    // If the heavy side cannot be built (e.g. provider removed), fall back to
    // the chat side so the router degrades to a single-model passthrough.
    const safeHeavy = (() => {
      try {
        const side = this.buildSide(heavyName, heavyModel);
        return side;
      } catch {
        return { ...this.chat };
      }
    })();
    this.heavy = safeHeavy;

    // Optional offline fallback (e.g. local ollama). When it cannot be built —
    // e.g. provider missing — offline routing degrades to the chat side.
    const offlineName = routing?.offlineProvider;
    const offlineModel = routing?.offlineModel;
    if (offlineName) {
      try {
        this.offline = this.buildSide(offlineName, offlineModel || this.chat.model);
      } catch {
        this.offline = undefined;
      }
    }
  }

  private buildSide(name: string, model: string): { provider: LLMProvider; providerName: string; model: string } {
    const r = createProvider(this.config, name);
    // Honor an explicitly requested model. The old `models.includes` guard
    // silently swapped in the provider default, which made `--model` and
    // `/model` no-ops for local Ollama models missing from the static list.
    const chosen = typeof model === "string" && model.trim() ? model.trim() : r.model;
    return { provider: r.provider, providerName: r.name, model: chosen };
  }

  /** Rebuild the chat (light) side after a provider switch. */
  setChat(name: string, model?: string): boolean {
    try {
      this.chat = this.buildSide(name, model ?? this.chat.model);
      return true;
    } catch {
      return false;
    }
  }

  /** Rebuild the heavy side after a provider switch. */
  setHeavy(name: string, model?: string): boolean {
    try {
      this.heavy = this.buildSide(name, model ?? this.heavy.model);
      return true;
    } catch {
      return false;
    }
  }

  /** Override the fallback classifier at runtime (tests, debugging). */
  setClassifier(fn: (text: string) => Promise<"chat" | "heavy">): void {
    this.classifierOverride = fn;
  }

  names(): { chat: string; heavy: string } {
    return { chat: this.chat.providerName, heavy: this.heavy.providerName };
  }

  chatIdentity(): { provider: string; model: string } {
    return { provider: this.chat.providerName, model: this.chat.model };
  }

  heavyIdentity(): { provider: string; model: string } {
    return { provider: this.heavy.providerName, model: this.heavy.model };
  }

  /** A provider to fail over to mid-turn when the active side dies — the
   *  other cloud routing side when there is one, the offline/local model only
   *  as a last resort. Used by the agent loop's onProviderFailover: a daily
   *  token quota or a dead endpoint must not end a heavy task that another
   *  configured model could finish. `from` is the side (or every side already
   *  tried this turn: providerName + model), so none of them is handed back;
   *  taking a list is what lets a turn hop heavy → chat → offline instead of
   *  bouncing between the two sides that already failed. Null when no untried
   *  side exists. */
  fallbackSide(from?: { providerName?: string; model?: string } | Array<{ providerName?: string; model?: string }>): {
    provider: LLMProvider;
    providerName: string;
    model: string;
    /** Token limits of the candidate side, so the loop trims/paces against the
     *  model it actually switched to (heavy and chat carry different caps). */
    maxInputTokens?: number;
    maxInputTokensPerMinute?: number;
  } | null {
    const excluded = Array.isArray(from) ? from : from ? [from] : [];
    const same = (side: { providerName: string; model: string }) =>
      excluded.some((f) => side.providerName === f.providerName && side.model === f.model);
    // Cloud first: the offline model is a plan-B that often cannot actually
    // do heavy coding work, so it must not be preferred over a cloud peer.
    const candidates: Array<{
      provider: LLMProvider;
      providerName: string;
      model: string;
      maxInputTokens?: number;
      maxInputTokensPerMinute?: number;
    }> = [
      { ...this.heavy, maxInputTokens: this.heavyMaxInputTokens, maxInputTokensPerMinute: this.heavyMaxInputTokensPerMinute },
      { ...this.chat, maxInputTokens: this.chatMaxInputTokens, maxInputTokensPerMinute: this.chatMaxInputTokensPerMinute },
      // Local model: no per-minute pacing, and keep the heavy budget instead of
      // the 4000-token offline-chat cap so a heavy task's history survives.
      ...(this.offline ? [{ ...this.offline, maxInputTokens: this.heavyMaxInputTokens, maxInputTokensPerMinute: undefined }] : []),
    ];
    for (const side of candidates) {
      if (same(side)) continue;
      return side;
    }
    return null;
  }

  offlineIdentity(): { provider: string; model: string } | null {
    if (!this.offline) return null;
    return { provider: this.offline.providerName, model: this.offline.model };
  }

  isHeavy(route: RouteResult): boolean {
    if (route.kind) return route.kind === "heavy";
    return route.providerName === this.heavy.providerName && route.model === this.heavy.model;
  }

  /** Pick the model for this turn. Never returns "ambiguous" — it resolves on the
   *  cheap side or via the classifier. */
  async resolve(userMessage: string, mode: RoutingMode, taskActive = false): Promise<RouteResult> {
    if (mode === "chat") return this.route("chat", userMessage);
    if (mode === "heavy") return this.route("heavy", userMessage);

    const c = classifyMessage(userMessage);
    if (c === "heavy") return this.route("heavy", userMessage);
    if (c === "chat") return this.route("chat", userMessage);

    // Ambiguous: stay heavy when mid-task, otherwise ask the cheap model.
    if (taskActive) return this.route("heavy", userMessage);
    if (this.strategy === "hybrid") {
      const verdict = await this.classifyWithQwen(userMessage);
      return this.route(verdict, userMessage);
    }
    return this.route("chat", userMessage);
  }

  /**
   * Offline fallback: always routes to the local model (chat side of the local
   * provider, or the chat side if no offline provider is configured). Heavy
   * tasks are NOT routed here — the REPL queues them instead via classifyMessage
   * + enqueueTask. Kept separate from resolve() so online behaviour is unchanged.
   */
  resolveOffline(_userMessage: string): RouteResult {
    const side = this.offline ?? this.chat;
    return {
      provider: side.provider,
      providerName: side.providerName,
      model: side.model,
      maxInputTokens: this.offline ? 4000 : this.chatMaxInputTokens,
      maxInputTokensPerMinute: this.offline ? undefined : this.chatMaxInputTokensPerMinute,
      offline: true,
    };
  }

  private route(kind: "chat" | "heavy", _userMessage: string): RouteResult {
    const side = kind === "chat" ? this.chat : this.heavy;
    const heavy = kind === "heavy";
    return {
      provider: side.provider,
      providerName: side.providerName,
      model: side.model,
      maxInputTokens: heavy ? this.heavyMaxInputTokens : this.chatMaxInputTokens,
      maxInputTokensPerMinute: heavy ? this.heavyMaxInputTokensPerMinute : this.chatMaxInputTokensPerMinute,
      kind,
    };
  }

  /** Cheap-model one-word verdict for ambiguous messages. Defaults to "chat"
   *  on any failure so the conversation never blocks on the classifier. */
  private async classifyWithQwen(text: string): Promise<"chat" | "heavy"> {
    if (this.classifierOverride) {
      try {
        return await this.classifierOverride(text);
      } catch {
        return "chat";
      }
    }
    const messages: Message[] = [
      { role: "system", content: CLASSIFIER_SYSTEM },
      { role: "user", content: text },
    ];
    const opts: ChatOptions = { model: this.chat.model, messages, max_tokens: 4, temperature: 0, timeoutMs: 10_000, timeoutIdleMs: 8_000 };
    try {
      const res: StreamResult = await this.chat.provider.streamChat(opts, () => {});
      const word = (res.text ?? "").trim().toLowerCase();
      if (word.includes("heavy")) return "heavy";
      if (word.includes("chat")) return "chat";
    } catch {
      /* fall through to "chat" */
    }
    return "chat";
  }
}