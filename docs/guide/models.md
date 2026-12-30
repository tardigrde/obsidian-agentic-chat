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
endpoint. Those model fields set the model for new chats. Inside a chat,
click the model pill or run `/model` to change that chat's model; the choice is
saved with the chat, so reopening it keeps that model and other chats are not
affected.

## Profiles

A **profile** is one saved setup: provider, server URL, API key, and model. Use
profiles to keep, for example, a local server, a company gateway, and
OpenRouter side by side, and to switch without typing a URL or key again.

- **Start.** You have three profiles from the beginning: OpenRouter, Ollama, and
  OpenAI-compatible. After an update they hold the settings you had.
- **Manage.** In **Settings → Models > Manage profiles**, **Profile** chooses the
  profile that the fields below it belong to, and **Add profile** makes a new
  one. You can rename, duplicate, and delete a profile. A copy does not include
  the API key or credentials in the URL. The provider data policy applies to all
  OpenRouter profiles, and the network proxy applies to all profiles.
- **Default.** New chats start with the **Default profile**. Changing it does not
  change existing chats. The default profile cannot be deleted.
- **Switch a chat.** Click the model pill or run `/model`, then **Switch
  profile…**. The chat takes the profile's model and keeps its effort. Its next
  message sends the conversation so far to the new provider. Other chats do not
  change.
- **Subagents and `/compact`** use the chat's profile. If you ask for it in the
  chat ("use my Work profile for this subagent"), the agent can start a subagent
  on another saved profile after you approve the call. A follow-up to that
  subagent stays on it.
- **A profile is gone or has no key.** The chat stays readable, but it sends
  nothing until you pick another profile. Your text stays in the composer.
  The default profile without a key is different: the chat asks you to add it.
- **Upgrading from 1.6.x.** Chats whose saved provider or profile is missing or
  has no API key no longer fall back silently to the default provider — pick a
  profile with `/model` or restore its key in **Settings → Models**. On Ollama,
  `/model` now opens the shared profile and model picker instead of the old
  Ollama-only model list.
- **Downgrading to an older release.** Custom profiles are forward-only: opening
  a custom-profile chat on 1.6.1 or earlier ignores the unknown profile field
  and falls back to that older build's default OpenAI-compatible or provider
  setup.

An API key goes only to the server of its own profile; changing a profile's
server URL or preset to a different origin clears its stored API key. The
OpenRouter privacy switches, the proxy, and the spend caps are shared by all
profiles.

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
