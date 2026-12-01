# Troubleshoot

If something fails, find the symptom below. Run `/doctor` first for configuration problems. It audits runtime health, agent plugins, and MCP servers in one panel.

## No model answers

| Symptom | Fix |
| --- | --- |
| Model list is empty, or a model reports no compliant endpoint | Strict privacy routing is filtering out every endpoint. Pick another model, or relax **Require zero data retention** or **Deny prompt logging and training** in settings. |
| `Invalid API key` or `401` | Paste the key again in **Settings > Agentic Chat > Models**. OpenRouter keys come from [openrouter.ai/keys](https://openrouter.ai/keys). |
| Ollama `connection refused` | Start the Ollama server. Keep the default URL `http://localhost:11434` unless your server uses another address. No API key is needed. |
| Gateway errors on OpenWebUI, LM Studio, or vLLM | Set the base URL to the gateway API path that serves `/chat/completions` (a URL with no path gets `/api`). For OpenWebUI, use `http://localhost:3000/api`. Paste the bearer token and the exact model id that the gateway exposes. |
| `net::ERR_NO_SUPPORTED_PROXIES` (desktop) | Use `http://host:port` with no trailing slash. The plugin accepts only the http scheme. On mobile, leave the plugin proxy fields empty and use the device or VPN proxy. |
| Timeouts before the response starts | The request timeout is fixed at 90s, with two retries on rate limits and transient errors. Try another model or provider, and check your network or proxy. |

## The agent cannot change my notes

| Symptom | Fix |
| --- | --- |
| The agent says a note is private, or does not find it in lists and search | The note matches an ignore rule. Check **Advanced > Ignored files**. |
| Every write asks for approval | Safe mode asks before each write. Approve the call, set a per-tool policy under **Agent > Approval gates**, or switch the mode with the composer Safe/YOLO toggle. YOLO auto-approves most mutating tools, but a per-tool **ask** or **deny** still applies, and a recursive folder delete still asks (unless the delete tool is set to allow). The mode resets to Safe when the plugin starts. |
| A denied tool stays blocked | A per-tool **deny** overrides everything, including YOLO. Change it under **Agent > Approval gates > Per-tool overrides**. |

## Cost and context

| Symptom | Fix |
| --- | --- |
| `Spend cap of $X reached`, new turns blocked | Raise or disable **Hard spend cap (USD)** under **Notifications** (`0` disables it), then continue, or start a new conversation. Check spend with `/usage`. The cap also stops the running turn when the conversation cost reaches the limit. |
| Cost alert toast | One notice when the conversation cost passes your **Cost alert** threshold (`0` disables it). The notice is informational. |
| Old turns disappear | Auto-compaction summarizes them at 80% context fill by default. Reopen large outputs through artifact references, or run `/compact [instructions]` to control what the summary keeps. |
| Unknown context window disables compaction | The plugin could not match the model slug in the OpenRouter catalog. For the **OpenAI-compatible** provider, set **Context window (tokens)** (`0` means auto-detect). |

## Skills

| Symptom | Fix |
| --- | --- |
| Edited skill files are not picked up | Restart Obsidian to rebuild the vault index. Dot-folders created outside Obsidian can be stale. Built-in skills come from the plugin itself; a vault skill with the same name overrides one (`/doctor` notes it). |

Also see the [FAQ](./faq.md). If these steps do not help, run `/doctor` (problems, provider, model, mode, thinking level, session, MCP) and include its output in the report.
