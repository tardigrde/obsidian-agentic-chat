# Setup

Open **Settings > Agentic Chat** after you install the plugin, then pick a provider on the **Models** tab.

## OpenRouter

OpenRouter is the default provider. The default model is `deepseek/deepseek-v4.1-flash`, the model the eval suite measures. See [Choosing a model](./models.md).

1. Create an API key at [openrouter.ai/keys](https://openrouter.ai/keys).
2. Paste it into **Settings > Agentic Chat** on the **Models** tab.
3. Pick a model that supports tools. Model browsing shows only options that satisfy the zero-data-retention routing requirements while the strict defaults are on.
4. Keep the strict privacy routing defaults unless you want a broader provider set. Strict routing can mean a model has no compliant endpoint. In that case, pick another model, relax **Require zero data retention** or **Deny prompt logging and training** (prompts may then be logged or used for training), or use Ollama.

## First chat

1. Click the ribbon icon or run **Agentic Chat: Open chat**.
2. Open a note, so the agent knows which note is active, then send a prompt such as `Summarize @Meeting-notes`.
3. The activity line above the answer shows which notes the agent read. Click it to see each step.
4. Ask for a small edit, approve the diff, then run `/undo` to revert it.

If the model list is empty, see [Troubleshoot](./troubleshoot.md#no-model-answers). For more prompts, see [Recipes](./recipes.md).

## Ollama

Use Ollama when you want fully local model calls.

1. Run a local Ollama server.
2. Pull a model that supports tools.
3. Set the provider to **Ollama (local)**.
4. Keep the default server URL, `http://localhost:11434`, unless your Ollama server uses another address.
5. Enter the Ollama model tag.

Ollama requests stay on your device unless your own Ollama setup routes them elsewhere.

## OpenAI-compatible gateways

Choose **OpenAI-compatible** for gateways such as OpenWebUI, LM Studio, vLLM, llama.cpp, Chutes, or Venice.ai.

Set the base URL to the gateway API path that serves `/chat/completions`, for example `http://localhost:1234/v1` for LM Studio. A URL with no path gets `/api`. For OpenWebUI you can use the site root or the API base directly, because the plugin resolves a bare OpenWebUI root to `/api`. The default local OpenWebUI API base is:

```text
http://localhost:3000/api
```

Then paste the gateway bearer token and the model id that the gateway exposes.

## Thinking level

Some models support adjustable reasoning effort. The default is `off`. Set it with the effort value in the composer's model pill (Alt+click cycles it) or with `/effort [level]`. The choice persists:

| Level | When to use it |
| --- | --- |
| `off` | Default. Send no reasoning parameter; the provider decides. Some routes return no reasoning, while `deepseek/deepseek-v4.1-flash` can apply its own `high` default. |
| `low` | Explicit low reasoning, and the level the eval suite pins for a reproducible measurement. |
| `minimal`, `medium` | Less or more reasoning than `low` for the task in front of you. |
| `high`, `xhigh`, `max` | Hard planning and research. These levels use more tokens. `xhigh` and `max` show only on models that offer them. |

Other models ignore the setting. `off` is provider-dependent: a named level is the only way to ask for the same amount of reasoning every time. A saved choice still wins; nothing migrates an existing level.

## Proxy settings

On desktop, **Models > Network proxy > HTTP proxy** lets plugin-owned model, model-browsing, web, MCP, and observability requests use an HTTP proxy. Enter `http://host:port` with no trailing slash. The plugin accepts only the http scheme.

On mobile, leave the plugin proxy fields empty and use the device, VPN, or network proxy.

