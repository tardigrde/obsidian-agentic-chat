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
endpoint.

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
- The plugin assumes a 128k context window and you cannot change it. For a
  smaller one, run `/compact`, or use **OpenAI-compatible** with **Context
  window (tokens)**.

## Reasoning effort

`/effort <level>` or the composer pill sets how much the model thinks; models
without reasoning support ignore it. Levels: `off` (default; the provider
decides, and `deepseek/deepseek-v4.1-flash` may apply its own `high` on some
routes), `minimal`, `low` (what the evals measure), `medium`, `high`, `xhigh`,
and `max` (`xhigh` and `max` only where offered; higher levels cost more tokens).
A named level gives the same reasoning every time; a saved choice wins, and
nothing migrates an existing level.

## What a session costs

You pay your provider per token. `/usage` shows tokens and cost. The composer
shows a next-request estimate and a context-fill bar; *Agent → Spend limits*
has a one-time **Cost alert (USD)**, a **Spend cap per conversation (USD)**, and a **Spend cap, all conversations (USD)**, all off at
`0`. Prices come from OpenRouter's public catalog, refreshed every three days.
More: [Cost and context](./troubleshoot.md#cost-and-context).
