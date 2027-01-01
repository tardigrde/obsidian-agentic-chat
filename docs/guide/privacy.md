# Privacy model

Agentic Chat sends vault content only to the services you configure. Chat
requests go to your model provider; web, MCP, and observability add opt-in
egress. Every tool call renders inline, and mutating calls need approval.

## Defaults

- No telemetry or analytics. The plugin's only own request fetches OpenRouter's
  public model catalog for local pricing, whatever provider you use. It runs at
  start when the cache is missing or older than three days, and again (OpenRouter only) when a
  model is not in the cache. It has no vault content.
- With **OpenAI-compatible** or **Ollama**, the plugin also asks your own
  server what the model supports (reasoning levels, context window, output
  cap). It reads `/model_group/info`, `/models`, `/api/v1/models` and `/props`
  (OpenAI-compatible) or `/api/show` (Ollama) on the base URL's host only,
  with your key, at most once a day per model (a lookup that finds nothing is tried again after an hour), and caches the answer in the
  plugin folder (`capabilities-cache.json`). It has no vault content.
- Web access, MCP, and observability export are off by default. Ollama keeps
  prompts, notes, and tool results on your device if its server is local.
- API keys, MCP secrets, web-search keys, OAuth tokens, proxy credentials, and
  a `user:pass@` typed into a model, Ollama, SearXNG, or observability URL use
  Obsidian secret storage. One exception is plain text: a literal header in a
  package's `mcp.json`.
- `data.json` stores secret ids and non-secret settings, not secret values.
- With Web access off, remote images in an assistant answer are not loaded.

## OpenRouter routing

| Setting | Effect | Default |
| --- | --- | --- |
| Require zero data retention | `zdr: true`, only endpoints that retain nothing | on |
| Deny prompt logging and training | `data_collection: "deny"` | on |
| Allow provider fallbacks | Fallbacks only if they obey the same privacy rules | on |

Strict routing can mean a model has no compliant endpoint: choose another
model, relax the settings deliberately, or use Ollama.

## Private notes

**Settings > Agent > Ignored files > Ignored paths** takes rules separated by
commas or new lines: a path glob or name (`Private/`, `*.secret.md`,
`**/diary/**`, `private`), a tag (`#private`, nested tags too, in frontmatter or
inline), or a property (`private=true`, or `private=` for any value).

The agent cannot read, list, search, or change a matching note. A rule for a folder's contents (`private/*`, `**/private/**`) also hides the folder itself. A tag or property
rule also covers notes in hidden folders, which Obsidian does not index. A
private path is blocked before any approval card, and a folder listing counts the
items it hides.
The agent can read a hidden file or a file in a hidden folder when it knows the
exact path, but it does not list hidden files. A rule in Ignored paths still
hides it, and `.obsidian`, `.git` and `.trash` are never readable.
A private active note shows a "🔒 private, not sent" chip. Two exceptions reach
the model: the standing-instructions file (`AGENTS.md`, `CLAUDE.md`,
`GEMINI.md`), sent every turn even if it matches a glob, and an image you attach
yourself. Do not keep secrets there.

## Opt-in egress

Web access sends search queries to the selected backend and fetched URLs to the
target sites. MCP sends tool arguments to your servers; remote servers must use
HTTPS. Observability sends traces to your endpoint, metadata-only by default.
The experimental Auto mode sends your messages and the waiting change to a second
model on OpenRouter, always with zero data retention:
[what it sends](../features/auto-mode.md#what-it-sends).

## Document import

`import_document` extracts vault text into local, plugin-managed artifacts and
sends it to the model only when the agent reads them. When you make a document
private later, the agent can no longer read its stored text. This goes by the
path that the document had when it was imported.

## Disclosures

Per the [Obsidian Developer Policies](https://docs.obsidian.md/Developer+policies):

- **Network use.** Requests go to the model provider you configure, under the
  routing settings above: the one of the chat's
  [profile](./models.md#profiles), or of the saved profile a subagent was started on; opt-in features send data only when enabled. The
  pricing and capability requests have no vault content.
- **Account and payment.** OpenRouter needs your account and API key and bills
  hosted models to it. The plugin is free. Ollama needs no account.
- **File access.** The agent reads and changes vault files through Obsidian's
  vault API, only on your prompts. Mutating tools pass the approval gate. Deletes
  follow your Obsidian deletion setting. With a trash setting, a file goes to
  trash when Obsidian or the OS can; if both fail, it is removed permanently. Ignored files stay hidden.
- **Telemetry.** None. Observability sends data only after you enable it and set
  an endpoint.
- **Source.** Open source under the MIT license.
