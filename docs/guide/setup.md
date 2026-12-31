# Setup

After install, open **Settings > Agentic Chat** and pick a provider on the
**Models** tab.

## OpenRouter

OpenRouter is the default. The default model, `deepseek/deepseek-v4.1-flash`, is
the one the eval suite measures ([Choosing a model](./models.md)).

1. Create a key at [openrouter.ai/keys](https://openrouter.ai/keys) and paste it
   on the **Models** tab.
2. Pick a model that supports tools. With the strict defaults on, the list shows
   only models that meet the routing requirements.
3. Keep strict routing unless you want a broader provider set. Strict routing can
   leave a model with no compliant endpoint: pick another model, relax
   **Require zero data retention** or **Deny prompt logging and training**
   (prompts may then be logged or used for training), or use Ollama.

## First chat

1. Click the ribbon icon or run **Agentic Chat: Open chat**.
2. Open a note, so the agent knows the active note, then send a prompt such as
   `Summarize @Meeting-notes`.
3. The activity line above the answer names the notes the agent read. Click it
   for each step.
4. Ask for a small edit, approve the diff, then run `/undo`.

If the model list is empty, see [Troubleshoot](./troubleshoot.md#no-model-answers).
More prompts: [Recipes](./recipes.md).

## Ollama

1. Run a local Ollama server.
2. Pull a model that supports tools.
3. In **Settings → Models**, set **Default profile** to **Ollama (local)** and
   enter the model tag.
4. Keep the default URL, `http://localhost:11434`, unless your server differs.

Ollama requests stay on your device unless your own setup routes them elsewhere.

## OpenAI-compatible gateways

Set **Default profile** to **OpenAI-compatible** for OpenWebUI, LM Studio, vLLM, llama.cpp, Chutes,
or Venice.ai. Set the base URL to the path that serves `/chat/completions`, for
example `http://localhost:1234/v1` for LM Studio; a bare URL gets `/api` for
Chat Completions. For OpenWebUI, the site root and the API base both work. The
default local base is:

```text
http://localhost:3000/api
```

Most gateways speak Chat Completions. Some endpoints offer only the Responses
API (`POST /responses`, for example `https://api.meta.ai/v1/responses`): set
**API format** to **Responses** for those, and enter the full API base (for
example `http://localhost:3000/api`) — a bare root does not get `/api` added
for Responses. Pasting the full `/responses` (or `/chat/completions`)
endpoint into the Base URL field switches the format for you. An OpenRouter
URL under OpenAI-compatible does not send the OpenRouter privacy routing
(zero data retention, deny data collection); use the OpenRouter provider for
that.

Then paste the gateway bearer token and the model id that the gateway exposes.
To keep a second gateway next to this one, add a [profile](./models.md#profiles).

## Thinking level

Some models support adjustable reasoning effort. The default is `default`: the
request names no effort and the provider decides. Set it with the effort value
in the composer's model pill (Alt+click cycles it) or `/effort [choice]`; the
choice persists. Choices and guidance:
[Choosing a model](./models.md#reasoning-effort).

## Proxy settings

On desktop, **Models > Network proxy (all profiles, advanced) > HTTP proxy** sends plugin-owned model,
model-browsing, web, MCP, and observability requests through an HTTP proxy. Enter
`http://host:port` with no trailing slash; only http is accepted.

On mobile, leave the plugin proxy fields empty and use the device, VPN, or
network proxy.
