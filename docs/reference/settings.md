# Settings reference

**Settings > Agentic Chat** has three tabs: **Models**, **Agent**, and **Advanced**. Agent holds what the agent may touch and spend: Ignored files, Approval, Spend limits, Auto-compaction (under its Context window heading), and Experimental features. The Context window (tokens) override is on Models. Defaults below are plugin defaults.

**Models** holds your [profiles](../guide/models.md#profiles): each is one provider, server, key, and model. New chats start with the default profile. A chat changes only its own profile and model with `/model` or the composer model pill, and keeps them when reopened; its reasoning effort is saved with the chat too. If a chat's profile is deleted or has no API key, the chat stays readable and sends nothing until you pick another profile.

## Models

| Setting | Default | Notes |
| --- | --- | --- |
| Default profile <!-- key: provider --> | OpenRouter (`openrouter`) | The profile of new chats. |
| Profile (under **Manage profiles**) | the default profile | Chooses the profile that the provider fields below belong to. **Add profile** asks for the provider; it cannot be changed later. **Copy or delete** duplicates or deletes. A profile you add also has an **Effort** for new chats. |
| OpenRouter model <!-- key: openrouterModel --> | `deepseek/deepseek-v4.1-flash` | Must support tools. **Browse** hides models without tool support (and, with strict routing on, without zero retention). |
| Ollama server URL <!-- key: ollamaBaseUrl --> | `http://localhost:11434` | No API key needed. A trailing `/v1` is accepted and not doubled. |
| Ollama model <!-- key: ollamaModel --> | `llama3.1` | The tag must support tools. |
| OpenAI-compatible base URL <!-- key: openaiCompatibleBaseUrl --> | `http://localhost:3000/api` | Must serve `/chat/completions` (or `/responses` with API format Responses), streamed as server-sent events (as OpenAI, LiteLLM, vLLM, LM Studio and llama.cpp do) or as one JSON answer; a bare gateway root resolves to `/api` for Chat Completions (with Responses, enter the full API base). A pasted `/chat/completions` or `/responses` endpoint is accepted and sets the API format. An OpenRouter URL here does not send the OpenRouter privacy routing; use the OpenRouter provider for that. |
| OpenAI-compatible model <!-- key: openaiCompatibleModel --> | empty | Model ID served by the OpenAI-compatible gateway. |
| OpenAI-compatible API format <!-- key: openaiCompatibleApiFormat --> | `chat-completions` | `chat-completions` (`POST /chat/completions`) fits most gateways; `responses` (`POST /responses`) for an endpoint that offers only the Responses shape. |
| Context window (tokens), OpenAI-compatible only <!-- key: openaiCompatibleContextWindow --> | `0` (auto-detect) | Asks the gateway first (LiteLLM `/model_group/info`, `/models`, LM Studio, llama.cpp), then matches the same model slug in the OpenRouter catalog (exact or unambiguous suffix); an unknown window disables auto-compaction. |
| Deny prompt logging and training <!-- key: privacy.denyDataCollection --> | on | OpenRouter only; providers that do not store or train on prompts. |
| Require zero data retention <!-- key: privacy.requireZDR --> | on | OpenRouter only; zero-retention endpoints. |
| Allow provider fallbacks <!-- key: privacy.allowFallbacks --> | on | OpenRouter only; another compliant provider. |
| No proxy <!-- key: network.noProxy --> | `localhost,127.0.0.1,::1` | Hosts that skip the plugin proxy. |
| HTTP proxy (desktop) <!-- key: network.proxyUrl --> | empty | `http://host:port`, no trailing slash, http only; covers model calls, browsing, **web tools (search, fetch, download), the pricing catalog**, MCP, and observability. MCP and observability have optional overrides. A `user:pass@` in the URL moves to Obsidian secret storage on save; the field then shows the URL without it. Clear the URL to forget the credentials. On mobile, use the device or VPN proxy. |

Sampling is fixed: temperature `0.3`, the model's own output cap (none sent to an OpenAI-compatible gateway that does not report one), a `90s` request timeout, and two retries on transient errors. A busy provider (rate limit, overload, high demand) gets three retries, after about 2, 5 and 10 seconds, or after the time its `Retry-After` names.

Keys live in Obsidian secret storage; `data.json` stores secret ids, not values.

## Agent

### Ignored files

- **Ignored paths**: private rules, comma- or newline-separated: a path glob or name, a `#tag`, or a `key=value` property (`key=` for any value). A matching note is private: the agent cannot read, list, search, or change it. A rule for a folder's contents (`private/*`, `**/private/**`) also hides the folder itself. Write `/` between folders: a rule with a backslash is refused when you save, because a vault name cannot hold one. A leading `./` and a doubled `//` are ignored. See [Privacy](../guide/privacy.md#private-notes).

### Approval

| Setting | Default | Notes |
| --- | --- | --- |
| Per-tool overrides | default | One row per built-in tool: allow, ask, or deny. **Default** shows what an unset tool follows: a read-only tool runs; a tool that changes the vault asks in Safe and runs in YOLO. A row wins over the mode, so a **Deny** holds in YOLO too. A recursive delete always asks unless the delete row is Allow. There is no global setting for all tools ([ADR 0017](../adr/0017-one-permission-posture.md)). |

Switching to YOLO asks once to confirm. **Don't ask again** remembers that choice; the mode itself is runtime-only and starts Safe.

### Spend limits

The master switch controls background toasts; errors always show. **Cost alert (USD)** sends one notice when the cost passes an amount; **Spend cap per conversation (USD)** stops the running turn and blocks new turns at an amount. **Spend cap, all conversations (USD)** is the same stop for the sum of every conversation: it counts from the first turn after the update and never resets (rolling windows may come later). All three default to `0` (disabled). <!-- key: notifications.costAlertUsd --><!-- key: notifications.costCapUsd --><!-- key: notifications.totalCapUsd --> A cap stop lets the tools the agent already started finish and stops at the next model call, so the last note change can still be applied after the limit is reached.

### Context window

| Setting | Default | Notes |
| --- | --- | --- |
| Auto-compaction <!-- key: compaction.enabled --> | on | Starts at 80% context fill (fixed). The composer Safe/YOLO toggle is runtime-only and starts Safe at every launch. |

### Experimental

One toggle per experiment, off by default. An experiment can change or go away in any release, and it is outside the 1.x contract ([ADR 0018](../adr/0018-experimental-features-are-outside-the-contract.md)). A toggle that cannot run on the device is disabled and says why.

| Setting | Default | Notes |
| --- | --- | --- |
| Scripts (run_script) | off | Adds the `run_script` tool and its approval row. See [Scripts](../features/scripts.md). |
| Auto mode | off | Adds the mode **Auto** to the Safe/YOLO control. Needs a chat on OpenRouter. See [Auto mode](../features/auto-mode.md). |

### Thinking level and system prompt

The thinking level is not on this tab; each chat sets its own with the composer model pill or `/effort`, and a new chat starts from the default. The default `default` sends no reasoning parameter; `off` turns reasoning off where the model can ([Reasoning effort](../guide/models.md#reasoning-effort)).

The system prompt is built in; to change it, edit `AGENTS.md` at the vault root. See [Standing instructions](../features/agent-workflows.md#standing-instructions-agentsmd) for the rules and size limit.

## Advanced

### Web

Off by default; no web tools are registered until you enable them. <!-- key: web.enabled -->

| Setting | Default | Notes |
| --- | --- | --- |
| Search provider <!-- key: web.searchProvider --> | `tavily` (Tavily) | Tavily and Brave need an API key; SearXNG needs an instance URL. |
| Allowed hosts <!-- key: web.allowedHosts --> | empty (all public hosts) | Comma-separated suffixes for `fetch_url` and `download_file`, checked on the requested URL. A redirect is not re-checked. |

Search returns at most five results and fetch at most 10,000 characters per page by default; a tool call can ask for fewer or more.

### Agent plugins

Buttons: **Install plugin…** and **New skill…**, plus per-package enable toggles and spec status. See [Agent plugins](../features/agent-plugins.md).

### MCP

Off by default. <!-- key: mcp.enabled --> Servers live in agent plugin packages (`.agentic-plugins/`); see [MCP tools](../features/web-mcp-observability.md#mcp-tools) for add, auth, and per-server policy. An older settings-list server is not migrated; upgrade shows its name and URL to add it again.

### Observability

Off by default, and no endpoint is bundled. <!-- key: observability.enabled --> **Sample rate** (default `100`) sets the percent of turns exported. <!-- key: observability.sampleRate --> See [Observability](../features/web-mcp-observability.md#observability).

### Subagents

Ten subagents run at once in one turn; the rest queue. The limit is fixed, not a setting.

