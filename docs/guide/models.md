# Choosing a model

The agent works through tool calls, so the model must support **tool calling**.
You also trade off reliability, cost, speed, privacy, and context window.

## Recommendation

**Use the default: `deepseek/deepseek-v4.1-flash` on OpenRouter.** It is the
model the eval suite runs on, so it has measured numbers. Latest committed
`core` baseline (12 vault tasks, 3 runs each, effort `low`):

| Axis | Result |
| --- | --- |
| Correctness | 83% of tasks passed on all 3 runs; 94% of single runs passed |
| Cost | about **$0.002 per task** (~38k tokens, billed) |
| Speed | 4.4 s median per task |

Method and caveats: [Evals](../development/evals.md#tool-use-evals). Other
models work but are not measured here; if you switch, check approvals and edits
on a test note first.

## Picking another model

For the hardest reasoning or long research, use a larger frontier model with
`/effort high`. To keep everything local, use Ollama with a tool-capable model.
For a company gateway, choose **OpenAI-compatible** with the gateway's model id.

In **Settings → Models → Model → Browse**, the list shows only tool-capable
models, and with zero-data-retention routing on, only models with a compliant
endpoint. Those model fields set the default for new chats. Inside a chat,
click the model pill or run `/model` to change that chat's model (within its provider); the choice is
saved with the chat, so reopening it keeps that model and other chats are not
affected. If a chat's saved provider has no API key or is not set up, the chat
uses the default and shows a notice.

## Privacy and model choice

Strict routing can leave a model with no compliant endpoint, so **Browse** hides
it and requests fail. Pick another model, relax the routing settings knowingly,
or run Ollama. Details: [Privacy model](./privacy.md#openrouter-routing).

## Local models (Ollama)

- Pick a tag that supports tools; Ollama marks them on its
  [model search](https://ollama.com/search?c=tools). The settings default is
  `llama3.1`.
- Small local models make more tool-call mistakes. Keep **Safe** on, so you
  review each edit.
- The plugin reads the model's context length and reasoning support from
  Ollama's `/api/show`, and assumes 128k when it cannot. For a smaller window
  at runtime, run `/compact`, or use **OpenAI-compatible** with **Context
  window (tokens)**.

## Reasoning effort

`/effort <choice>` or the composer pill sets how much the model thinks for this
chat; the effort is saved with the chat. The pill offers only what the active
model supports:

- `default` (new installs): the request names no effort, so the provider
  decides. The pill shows the provider's level when it is known, for example
  `default (medium)`; `deepseek/deepseek-v4.1-flash` may apply `high` on some
  routes.
- `off`: turns reasoning off. Offered only when the model can (OpenRouter, and
  gateways that list `none` or on/off).
- `minimal`, `low` (what the evals measure), `medium`, `high`, `xhigh`, `max`:
  only the levels the model accepts; higher levels cost more tokens.

A model that does not reason shows `off` and no choices. A named level gives
the same reasoning every time. A saved choice the model does not offer falls
back to the nearest lower level, or `default`; the chat keeps the stored choice.
A model switch in a chat keeps that chat's effort; the settings default applies
to new chats.

Where the levels come from: OpenRouter's catalog; for **OpenAI-compatible**
and **Ollama**, the plugin asks your own server in the background (see
[Privacy](./privacy.md#defaults)) and keeps the answer for a day. A LiteLLM
proxy lists levels from `model_info` (`supports_reasoning`,
`supported_reasoning_efforts`); an admin can set those for a custom model.
Until an answer arrives, a reasoning model offers `low`, `medium`, `high`. If
the server rejects `reasoning_effort`, the plugin retries once without it and
stops sending it for that model until restart. `/doctor` → **Model
capabilities** shows each value and which source gave it.

Upgrading: a saved `off` on **OpenAI-compatible** or **Ollama** meant "send
nothing" before 1.2, so it now reads as `default`, once.

## What a session costs

You pay your provider per token. `/usage` shows tokens and cost. The composer
shows a next-request estimate and a context-fill bar; *Agent → Spend limits*
has a one-time **Cost alert (USD)**, a **Spend cap per conversation (USD)**, and a **Spend cap, all conversations (USD)**, all off at
`0`. Prices come from OpenRouter's public catalog, refreshed every three days.
Cost already billed stays counted after you edit an earlier prompt, and
subagent calls billed before a crash or reload still count in the conversation
total and cap. More: [Cost and context](./troubleshoot.md#cost-and-context).
