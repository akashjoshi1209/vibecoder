# Vibecoder

A free, open-source AI coding agent that lives in your terminal. Fully yours —
no payments, no accounts, no artificial limitations, and every layer is
customizable: the prompt, the loop, the tools, the providers.

- **Made for phones too** — runs on Android via Termux, right in your pocket. Small screen, light model, full agent.
- **Runs anywhere** — installs in one terminal command; works on plain Node.js ≥ 18.17 (Bun optional), Linux/macOS/Android.
- **Works offline and free** — defaults to local [Ollama](https://ollama.com); no API key required to start.
- **Or brings your own free tier** — GROQ, NVIDIA NIM, OpenAI, Anthropic, any OpenAI-compatible endpoint.
- **Designed to be customized** — `vibecoder setup` generates a config file you can edit; no limits, no paywall.

## Install

One command, from any terminal (desktop **or** Android/Termux):

```bash
curl -fsSL https://raw.githubusercontent.com/akashjoshi1209/vibecoder/master/scripts/install.sh | bash
```

The script downloads the prebuilt CLI straight from GitHub — no npm publishing,
no accounts, no build tools. It installs Node itself on Termux (Android); on a
desktop it verifies you have Node ≥ 18.17 first.

### Android (Termux)

```bash
# once (2 min setup): install Termux from F-Droid at https://f-droid.org/en/packages/com.termux/
pkg install -y curl
curl -fsSL https://raw.githubusercontent.com/akashjoshi1209/vibecoder/master/scripts/install.sh | bash

# free + fully offline on the phone:
pkg install -y ollama && ollama pull qwen2.5:1.5b
vibecoder
```

Termux is fully supported: `vibecoder doctor`, `setup`, the TUI, the queue
daemon, and offline Ollama all work. Feels like a native IDE on a phone.

### Desktop (Linux / macOS)

Same one-liner above. Or install the published npm package
([`vibecoder-cli`](https://www.npmjs.com/package/vibecoder-cli)) — it ships the
`vibecoder` command:

```bash
npm install -g vibecoder-cli     # requires Node ≥ 18.17
bun add -g vibecoder-cli         # if you prefer Bun
```

Verify:

```bash
vibecoder doctor
```

### Run it free, fully offline (optional but recommended)

```bash
curl -fsSL https://ollama.com/install.sh | sh
ollama pull qwen2.5:1.5b   # a small, fast local model (no account, no cost)
vibecoder
```

## Run

```bash
vibecoder                        # interactive REPL (auto-uses TUI when available)
vibecoder --prompt "task"        # single-shot
vibecoder "add a CLI flag"       # shorthand — same as --prompt
vibecoder --provider groq --model "qwen/qwen3.8-27b" --prompt "task"
vibecoder --resume               # resume your most recent conversation
vibecoder --resume mysession     # resume a named saved session
vibecoder --max-steps 10         # cap the agent loop (default 40)
vibecoder --cwd /some/path
vibecoder auto --done-when "npm test" --max-iterations 8 "fix the failing tests"   # unattended loop (see below)
```

### Choose your free model

Vibecoder supports any provider. Leave the API key blank for local models
(Ollama/vLLM); set `apiKeyEnv` for hosted ones.

| Provider | Key (in `~/.vibecoder/.env`) | Free? |
| --- | --- | --- |
| Ollama (local) | none | yes, offline |
| GROQ | `GROQ_API_KEY` | yes (free tier) |
| NVIDIA NIM | `NVIDIA_API_KEY` | yes (NVAI free credits) |
| OpenRouter | `OPENROUTER_API_KEY` | free tier models |
| OpenAI / Anthropic | `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | trial/paid |

```bash
vibecoder setup          # interactive: writes ~/.vibecoder/config.json + ~/.vibecoder/.env
vibecoder doctor         # checks install, config, providers, connectivity
```

Setup selects safer defaults unless you opt out: file tools stay inside the
workspace, and destructive shell commands ask before running. `vibecoder setup
--yes` also uses the safer preset. API keys entered during setup replace older
values in `.env`.

## Customizing vibecoder

Everything is a text file you own:

```bash
vibecoder setup                # generates the config you then edit
~/.vibecoder/config.json       # provider/model, system prompt, routing, timeouts, tools
~/.vibecoder/.env              # your API keys (private, never tracked)
```

`~/.vibecoder/config.json` is **deep-merged** over the built-in defaults, so you
only write the lines you want to change. Set `VIBECODER_CONFIG=/path/to.json` to
take full control (that file is used exactly as-is).

## Interactive mode

A full-screen TUI with scrollback, streaming responses, and a status bar.

- type a message and press Enter to run it — the prompt area auto-wraps
- multi-line input: `Shift+Enter`, or end a line with `\` then Enter, or paste
  text with newlines (bracketed paste keeps them as one message)
- `!command` — run a shell command directly, without the model (permission
  deny rules, network and destructive guards still apply)
- `@path` — inline a file (or directory listing) into your message; `Tab`
  completes file paths. Images: `/image <path>` stages them for the next message
- `ctrl-c` — interrupt a running task · clear the input line · exit when idle
- arrows / Home / End / `ctrl-left` / `ctrl-right` — move the cursor
- `Up` / `Down` — history; `Tab` — command completion
- `PageUp` / `PageDown` or the mouse wheel — scroll through the scrollback (`↑N/M` indicator in the status bar)
- the status bar shows the context-window use (`ctx N%`), and a background
  job's exit (`[bg-N] exited …`) is printed to the scrollback when it finishes
- before every turn a restore point is taken automatically — `/rewind` puts
  the workspace back to the latest one

Commands:

- `/provider <name>` and `/model <id>` — switch on the fly
- `/route [auto|chat|heavy]` — model routing mode (see below)
- `/approve [on|off]` — toggle per-tool approval prompts. Default **off** = no limits (agents act freely).
- `/task <prompt> ;; <prompt>` — run prompts as **isolated child loops in parallel** (max 4), each with its own 12-step budget, 120s timeout, unattended workspace-scope permissions and — with `--trace` — a sibling trace file (`…task-N.jsonl`). Flags: `--agent <name>` uses a preset from `.vibecoder/agents/<name>.md` (or `~/.vibecoder/agents/`, frontmatter `description`, `budget`, `worktree` + markdown body as system prompt); `--worktree` (or `worktree: true` in the preset) runs each child in a detached git worktree so edits never touch your tree (the path is printed on success, removed on failure). The model-facing `task` tool accepts the same `agent` / `worktree` fields per task. Parallel is safe for disjoint files / read-only work; anything mutating shared state (same files, git, `.env`, the queue) must stay serial.
- `/rewind [n|#id|list]` — restore the workspace to an automatic per-turn restore point (`n=1` is the latest; `list` shows them); same confirmation rules as `/restore`
- `/auto [options] <goal>` — run the **autonomous loop** in the TUI (same engine as `vibecoder auto`): the agent keeps working across turns until it declares the goal done, the `--done-when` check passes, or a budget runs out. `ctrl-c` interrupts; the conversation and cost ledger are updated when it finishes. Options: `--done-when <cmd>`, `--max-iterations <n>`, `--max-minutes <n>`, `--max-steps <n>`, `--approve-asks`, `--allow-destructive`, `--allow-network` (see `/auto --help`)
- `/image <path…>` — attach image file(s) to your next message (vision models)
- `/permissions` — show the active permission mode and `permissions.rules`. In the TUI, answering `all` at an approval prompt remembers an allow rule for that tool/command for the rest of the session; durable rules go in `permissions.rules` in `config.json`
- `/save [name]`, `/resume [name]`, `/list`, `/delete <name>`, `/new`, `/clear`
- `/about` — who vibecoder is: model card, provider, config, tools
- `/reload-config` — apply staged `config.json` edits made by the agent
- `/review-self-edits` — audit ledger + pending `config.json` diff
- `/undo-self-edits` — reset `config.json` to the last approved state
- `/cost` (`/usage`) — token + estimated cost report for the session
- `/context` — token budget breakdown (system prompt, messages, digest, tool schemas)
- `/compact` — summarize older history into a digest to free context
- `/todos` — show the agent's current `todo_write` checklist
- `/export [file]` — write the session transcript as markdown
- `/init [--force]` — draft an `AGENTS.md` for the current project
- `/brag`, `/graphify` — registered extension commands (also listed by `/help`)
- Custom prompt templates: `.vibecoder/commands/<name>.md` in the project or
  `~/.vibecoder/commands/<name>.md` (`$ARGUMENTS` is substituted)
- `/help` — command help

Project instructions are loaded automatically from `AGENTS.md`, `CLAUDE.md`,
`.vibecoder/AGENTS.md` or `.claude/CLAUDE.md` in the workspace, plus a personal
`~/.vibecoder/AGENTS.md`. A standalone `@path/to/file.md` line in an
instruction file imports that file, and `AGENTS.md` / `CLAUDE.md` files in
subdirectories are included too (bounded depth/count, cycles skipped).
Long-running processes can be started in the
background with the `bash_background` / `bash_output` / `bash_kill` tools, and
multi-step work is tracked with `todo_write`.

### Headless / scripting

`vibecoder --output-format json --prompt "task"` prints exactly one JSON object
to stdout (no banner, no streaming text): `text`, `provider`, `model`, `route`,
`finishReason`, `steps`, `toolCalls`, `usage`, `estimatedCostUsd`, plus
`blocked`/`reason` when a hook blocked the turn or `error` on failure. Exit code
is 0 when the turn ran; non-zero for bad flags.

### Autonomous mode (`vibecoder auto`)

Give the agent a goal and walk away. `vibecoder auto` runs the normal agent loop
as repeated turns, and between turns it decides whether to stop or nudge the
model into another turn — no human observation or prompting needed:

```bash
vibecoder auto "add input validation to the signup form and make sure the tests pass"
vibecoder auto --done-when "npm test" --max-iterations 8 "fix the failing tests"
vibecoder auto --detach --log run.log --max-minutes 30 "refactor src/queue.ts and keep tests green"
```

How it decides when to stop:

- **Control markers** — in autonomous mode the system prompt instructs the model
  to end every reply with `AUTONOMOUS_DONE` (goal complete and verified) or
  `AUTONOMOUS_CONTINUE: <next step>` (more to do). Markers are hidden from the
  live stream and stripped from the saved transcript and final text.
- **Completion check** — `--done-when "<cmd>"` runs a shell command after every
  turn that declares done or ends naturally. Exit 0 = verified. On failure, its
  output is fed back to the agent and the loop keeps going until it passes.
- **Limits are nudges, not exits** — if a turn hits the per-turn step cap
  (`--max-steps`, default from `config.maxSteps`) or the per-turn time limit, the
  next iteration is told to continue where it stopped. A natural stop without a
  marker gets one confirmation nudge, then is accepted as done.
- **Budgets** — `--max-iterations` (default 10, cap 100), `--max-minutes`
  (default 60, `0` = none), and `config.maxCostUsd` (checked cumulatively across
  iterations; if pricing/usage is unknown the run stops rather than guessing).

Safety, unchanged from interactive runs: file tools stay inside the workspace,
the destructive/network guards from `config.json` apply, and permission-model
`ask` requests are **refused** (nobody is there to answer) unless you pass
`--approve-asks`. `--allow-destructive` / `--allow-network` opt out of those two
guards for the run; the CLI's `--sandbox`, `--no-network`, `--deny-destructive`
flags still apply. A restore point is taken before the run; the transcript is
saved as a session (`auto-<timestamp>`), and `--output-format json` prints one
summary object (`status`, `iterations`, `verifications`, `finalText`, `usage`,
`estimatedCostUsd`, `sessionId`, …). Exit codes: `0` done/verified, `2` bad
arguments, `1` budget exhausted or error, `130` interrupted. `--detach` starts
the run in the background (log at `--log <file>` or
`<session-dir>/auto/auto-<ts>.log`) and prints the pid, log path and how to
stop it.

## Self-knowledge & self-editing

Vibecoder knows what it is: `/about` (and the `self_about` tool) report the
actual runtime provider, model ID, model card, config values, and tool list.
Honest caveat: vibecoder can't change its own weights. "Self-edits" mean
changes to its own `config.json`, tools, or source — in a **user install**
those live in `~/.vibecoder/`; in a **repo/dev install** they're your git tree.

Self-edits are **staged, audited, and revertible**, never silently live:

- Every write/edit to a self-file lands in the append-only `SELF_EDITS.jsonl` ledger (before/after SHA-256).
- A `config.json` edit only goes live after a human runs `/reload-config`.
- `/undo-self-edits` restores the last approved config — via `git restore` in repo installs, or timestamped snapshots in `~/.vibecoder/backups/` for user installs.
- The ledger cannot be modified or deleted through the file tools.

## Configuration (`config.json`)

Key fields:

- `provider` / `model` — defaults
- `permissions` — `allow`/`ask`/`deny` for destructive commands, network, and workspace-scoped filesystem access (see [THREAT_MODEL.md](THREAT_MODEL.md) for exactly what that does and does not protect)
- `permissions.rules` — remembered rules: `[{ "tool": "bash", "match": "npm test*", "action": "allow" }]` (`match` is a glob over the shell command or file path; omit `tool` for any tool; `deny` always outranks `allow`; `allow` only downgrades an `ask`)
- `hooks` — shell hooks run with `bash -lc`: `beforePrompt`, `beforeTool`, `afterTool`, `afterStep`, `onFinish`; each entry is `{ "command": "...", "matcher": "^bash$", "timeoutMs": 5000 }` (`matcher` is a tool-name regex, optional). The event is passed as `VIBECODER_HOOK_*` env vars. For `beforePrompt` / `beforeTool`, **exit code 2 blocks** the prompt/tool and the hook output is shown as the reason; other non-zero exits are advisory (logged, not blocking).
- `diagnostics` — `{ "command": "bun run typecheck", "timeoutMs": 60000 }`: after every successful `write_file` / `edit_file` the command runs and its output is appended to the tool result (pass/fail + exit code)
- `maxCostUsd` — an estimated spend guard. It needs known pricing and provider token usage; it limits output where possible, but one response can exceed the estimate.
- `temperature`, `maxInputTokens`, `maxInputTokensPerMinute` — sampling + budget controls
- `providers` — any OpenAI-compatible endpoint or Anthropic, one entry per provider
- `routing` — dual-model routing (fast chat model + heavy task model)
- `systemPrompt` — your agent's system instructions. Change it to change behavior entirely.

```jsonc
{
  "provider": "ollama",
  "model": "qwen2.5:1.5b",
  "providers": {
    "groq": {
      "type": "openai-compatible",
      "baseURL": "https://api.groq.com/openai/v1",
      "apiKeyEnv": "GROQ_API_KEY",
      "models": ["qwen/qwen3.8-27b"]
    }
  }
}
```

## Model routing

Route between a fast/cheap model for chat and a heavy model for coding tasks:

```jsonc
"routing": {
  "chatProvider": "groq",
  "chatModel": "qwen/qwen3.8-27b",
  "heavyProvider": "nvidia",
  "heavyModel": "nvidia/nemotron-3-ultra-550b-a55b",
  "strategy": "hybrid"
}
```

1. Keyword rules classify each message as *chat*, *heavy*, or *ambiguous*.
2. `hybrid` asks the cheap model to decide ambiguous cases (~1s); `keyword` treats them as chat.
3. **Sticky tasking** — once a turn runs on the heavy model and used tools, follow-ups stay heavy until a clearly-chat message.

Per-provider timeouts and rate-limit retries are configurable (`timeoutMs`,
`timeoutIdleMs`, `maxRateLimitRetries`).

## Architecture

```
src/
├── cli.ts / ui/repl.ts   entry, CLI subcommands (setup, doctor, queue), REPL
├── agent/                the agentic loop: reason → act → observe → repeat
├── llm/                  client (provider factory), router, providers, connectivity
├── tools/                agent tools — bash, files, search, net (Node-compatible)
├── config.ts             config resolution & user-merge
├── self-edit.ts          self-edit guardrails: ledger, snapshots, undo
├── doctor.ts / setup.ts  setup wizard + diagnostics
├── daemon.ts / queue*.ts offline task queue daemon
├── session.ts            saved conversations
└── ui/                   TUI (render, keys, scrolling, streaming) + terminal layer
```

## Extending

- **Add a tool:** drop a file in `src/tools/` calling `registerTool({ definition, run })` and import it in `src/ui/repl.ts`. Tools can shell out to any language. Every registration passes the locked tool schema (`src/tools/schema.ts`, `TOOL_SCHEMA_VERSION`): a lowercase name, JSON-schema inputs of type `object`, a string result (`ERROR:`/`BLOCKED` prefixes for failures/refusals), and optional `cost` hints + an `onTrace` hook the host calls after each execution.
- **Ship a tool without forking:** a **local plugin** — an npm package or plain `.mjs` file exporting `tools: Tool[]` (or `register(registerTool)`, or a default array). Discovered from `plugins: [...]` in `config.json`, a `"vibecoder.extension"` entry in the project's `package.json` (string or array, file or package dir), or `~/.vibecoder/plugins/`. Same schema lock; a broken or colliding plugin is a printed error at startup, never a crash. Skip with `--no-plugins` or `VIBECODER_NO_PLUGINS=1`. These are trusted local code — see [THREAT_MODEL.md](THREAT_MODEL.md).
- **Consume vibecoder as an MCP server:** `vibecoder mcp` serves the entire tool registry over MCP stdio (newline-delimited JSON-RPC 2.0: `initialize`, `tools/list`, `tools/call`, `ping`) — point Claude Desktop or any MCP host at it.
- **Consume MCP servers:** declare `mcpServers: { <name>: { command, args?, env?, timeoutMs? } }` in `config.json`. Their tools register as `mcp_<server>_<tool>` with `[mcp:<server>]` provenance in the description, are refused in plan mode, and time out per call (default 30s). Skip with `--no-mcp` or `VIBECODER_NO_MCP=1`.
- **Add a provider:** add an entry in `config.json` (any OpenAI-compatible URL works) or implement `LLMProvider` in `src/llm/providers/`.
- **Change behavior:** edit `systemPrompt` in `config.json`, or anywhere under `src/` — you own the loop.

## Development

```bash
git clone https://github.com/akashjoshi1209/vibecoder.git
bun install
bun run typecheck   # tsc --noEmit
bun test            # unit tests (never call an LLM)
bun run dev         # run from source
```

See [CONTRIBUTING.md](CONTRIBUTING.md) (also: the shipped CLI targets plain
Node ≥ 18.17, so `src/` must not use Bun-only APIs).

## License

MIT — see [LICENSE](LICENSE). Free for everyone, forever, no strings.
