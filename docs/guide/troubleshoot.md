# Troubleshoot

Run `/doctor` first for configuration problems: it audits runtime health, agent
plugins, and MCP servers in one panel. You can also ask the agent what is wrong: it
reads the same report with its `diagnostics` tool, but not the error of your last
message or the full error text of a server: paste those into the chat, without your
key. After a fix, send a new message; the agent then sees the new state.

## No model answers

| Symptom | Fix |
| --- | --- |
| Empty model list, or "no compliant endpoint" | Strict privacy routing filters out every endpoint. Pick another model, or relax **Require zero data retention** or **Deny prompt logging and training**. |
| `Invalid API key` or `401` | Paste the key again in **Settings > Agentic Chat > Models**. Keys: [openrouter.ai/keys](https://openrouter.ai/keys). |
| Ollama `connection refused` | Start the Ollama server. Keep the default URL `http://localhost:11434` unless your server differs. No API key is needed. |
| Gateway errors on OpenWebUI, LM Studio, or vLLM | Point the base URL at the gateway path serving `/chat/completions` (a bare root gets `/api` for Chat Completions); for OpenWebUI use `http://localhost:3000/api`. Paste the bearer token and model id. For a Responses-only endpoint, set **API format** to Responses and enter its full API base. |
| `net::ERR_NO_SUPPORTED_PROXIES` (desktop) | Use `http://host:port` with no trailing slash; only http is accepted. On mobile, leave the proxy fields empty and use the device or VPN proxy. |
| Timeouts before the response starts | The request timeout is 90 s, with two retries on transient errors and three when the provider is busy. Try another model, and check your network or proxy. |

## The agent cannot change my notes

| Symptom | Fix |
| --- | --- |
| The agent says a note is private, or cannot find it | The note matches an ignore rule. Check **Agent > Ignored files**. |
| Every write asks for approval | Safe mode asks before each write. Approve it, set a per-tool policy under **Agent > Approval gates**, or toggle Safe/YOLO. YOLO still honors a per-tool **ask**/**deny** and an MCP server **deny**, and a recursive delete still asks. The mode resets to Safe on start. |
| A denied tool stays blocked, or the agent says it does not have a tool | A **deny** (per tool, or on an MCP server) overrides the mode, including YOLO, and a denied tool is hidden from the agent. Change it under **Agent > Approval gates > Per-tool overrides**; it is back on the next message. |

## Cost and context

| Symptom | Fix |
| --- | --- |
| `Spend cap of $X reached`, new turns blocked | Raise or disable **Spend cap per conversation (USD)** or **Spend cap, all conversations (USD)** under **Agent > Spend limits** (`0` disables them; the message names the cap that stopped you), then continue or start a new conversation. `/usage` shows spend, and the cap also stops the running turn at the limit. |
| Cost alert toast | One notice when the conversation cost passes your **Cost alert** threshold (`0` disables it). It is informational. |
| Old turns disappear | Auto-compaction summarizes them at 80% context fill. Reopen large outputs through artifact references, or run `/compact [instructions]`. |
| Unknown context window disables compaction | The plugin could not match the model slug in the OpenRouter catalog. For **OpenAI-compatible**, set **Context window (tokens)** (`0` means auto-detect). |

## Skills

If edited skill files are not picked up, restart Obsidian to rebuild the vault
index; dot-folders created outside Obsidian can be stale. A vault skill overrides
a built-in skill with the same name (`/doctor` notes it). To hide the built-in skills,
turn off the `builtins` package in **Advanced > Agent plugins**. If the `skill`
tool is set to Deny, the agent gets no skill list.

Also see the [FAQ](./faq.md). If these steps do not help, run `/doctor` and
include its output in the report.
