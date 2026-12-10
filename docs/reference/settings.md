# Settings reference

**Settings > Agentic Chat** has three tabs: **Models**, **Agent**, and **Advanced**. Agent holds what the agent may touch and spend: Ignored files, Approval, Spend limits, and Auto-compaction (under its Context window heading). The Context window (tokens) override is on Models. Defaults below are plugin defaults.

## Models

| Setting | Default | Notes |
| --- | --- | --- |
| Provider | `openrouter` | `openrouter`, `ollama`, or `openai-compatible`. |
| OpenRouter model | `deepseek/deepseek-v4.1-flash` | Must support tools. **Browse** hides models without tool support (and, with strict routing on, without zero retention). |
| Ollama server URL | `http://localhost:11434` | No API key needed. |
| Ollama model | `llama3.1` | The tag must support tools. |
| OpenAI-compatible base URL | `http://localhost:3000/api` | Must serve `/chat/completions` (or `/responses` with API format Responses), streamed as server-sent events (as OpenAI, LiteLLM, vLLM, LM Studio and llama.cpp do) or as one JSON answer; a bare gateway root resolves to `/api` for Chat Completions (with Responses, enter the full API base). A pasted `/chat/completions` or `/responses` endpoint is accepted and sets the API format. An OpenRouter URL here does not send the OpenRouter privacy routing; use the OpenRouter provider for that. |
| OpenAI-compatible API format | `chat-completions` | `chat-completions` (`POST /chat/completions`) fits most gateways; `responses` (`POST /responses`) for an endpoint that offers only the Responses shape. |
| Context window (tokens), OpenAI-compatible only | `0` (auto-detect) | Asks the gateway first (LiteLLM `/model_group/info`, `/models`, LM Studio, llama.cpp), then matches the same model slug in the OpenRouter catalog (exact or unambiguous suffix); an unknown window disables auto-compaction. |
| Deny prompt logging and training | on | OpenRouter only; providers that do not store or train on prompts. |
| Require zero data retention | on | OpenRouter only; zero-retention endpoints. |
| Allow provider fallbacks | on | OpenRouter only; another compliant provider. |
| No proxy | local hosts | Hosts that skip the plugin proxy. |
| HTTP proxy (desktop) | empty | `http://host:port`, no trailing slash, http only; covers model calls, browsing, web tools, MCP, and observability. MCP and observability have optional overrides. A `user:pass@` in the URL moves to Obsidian secret storage on save; the field then shows the URL without it. Clear the URL to forget the credentials. On mobile, use the device or VPN proxy. |

Sampling is fixed: temperature `0.3`, the model's own output cap (none sent to an OpenAI-compatible gateway that does not report one), a `90s` request timeout, and two retries on rate limits and transient errors.

Keys live in Obsidian secret storage; `data.json` stores secret ids, not values.

## Agent

### Ignored files

- **Ignored paths**: private rules, comma- or newline-separated: a path glob or name, a `#tag`, or a `key=value` property (`key=` for any value). A matching note is private: the agent cannot read, list, search, or change it. A rule for a folder's contents (`private/*`, `**/private/**`) also hides the folder itself. See [Privacy](../guide/privacy.md#private-notes).

### Approval

| Setting | Default | Notes |
| --- | --- | --- |
| Before mutating tools | ask | Global allow, ask, or deny for vault-changing tools. |
| Per-tool overrides | default | One row per built-in tool: allow, ask, or deny. A recursive delete always asks unless allowed per tool. **Default** shows what an unset tool follows: read-only allows, mutating follows the global policy. Deny wins, including over YOLO; so does the global Deny (read-only mode). |

### Spend limits

The master switch controls background toasts; errors always show. **Cost alert (USD)** sends one notice when the cost passes an amount; **Spend cap per conversation (USD)** stops the running turn and blocks new turns at an amount. **Spend cap, all conversations (USD)** is the same stop for the sum of every conversation: it counts from the first turn after the update and never resets (rolling windows may come later). All three default to `0` (disabled). A cap stop lets the tools the agent already started finish and stops at the next model call, so the last note change can still be applied after the limit is reached.

### Context window

| Setting | Default | Notes |
| --- | --- | --- |
| Auto-compaction | on | Starts at 80% context fill (fixed). The composer Safe/YOLO toggle is runtime-only and starts Safe at every launch. |

### Thinking level and system prompt

The thinking level is not on this tab; set it with the composer model pill or `/effort`. The default `default` sends no reasoning parameter; `off` turns reasoning off where the model can ([Reasoning effort](../guide/models.md#reasoning-effort)).

The system prompt is built in; to change it, edit `AGENTS.md` at the vault root. See [Standing instructions](../features/agent-workflows.md#standing-instructions-agentsmd) for the rules and size limit.

## Advanced

### Web

Off by default; no web tools are registered until you enable them.

| Setting | Default | Notes |
| --- | --- | --- |
| Search provider | Tavily | Tavily and Brave need an API key; SearXNG needs an instance URL. |
| Allowed hosts | empty (all public hosts) | Comma-separated suffixes for `fetch_url` and `download_file`, checked on the requested URL. A redirect is not re-checked. |

Search returns at most five results and fetch at most 10,000 characters per page by default; a tool call can ask for fewer or more.

### Agent plugins

Buttons: **Install plugin…** and **New skill…**, plus per-package enable toggles and spec status. See [Agent plugins](../features/agent-plugins.md).

### MCP

Off by default. Servers live in agent plugin packages (`.agentic-plugins/`); see [MCP tools](../features/web-mcp-observability.md#mcp-tools) for add, auth, and per-server policy. An older settings-list server is not migrated; upgrade shows its name and URL to add it again.

### Observability

No endpoint is bundled or enabled by default; **Sample rate** (default 100) sets the percent of turns exported. See [Observability](../features/web-mcp-observability.md#observability).

### Subagents

Ten subagents run at once in one turn; the rest queue. The limit is fixed, not a setting.

