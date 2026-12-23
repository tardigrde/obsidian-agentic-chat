# Agentic Chat for Obsidian

A native Obsidian agent for desktop and phone. No CLI or companion app. It asks
before it changes your vault unless you tell it not to, and it has no shell. It
reads, searches, and edits your vault through typed, visible tool calls, one
activity line per turn. Bring your own model: OpenRouter, Ollama, or an
OpenAI-compatible gateway.

> Agentic Chat follows semantic versioning. Settings and old conversations keep
> working across 1.x. Requires Obsidian 1.13.0+.

**[Docs](https://tardigrde.github.io/obsidian-agentic-chat/)** ·
[Recipes](docs/guide/recipes.md) ·
[Choosing a model](docs/guide/models.md) ·
[FAQ](docs/guide/faq.md) ·
[Settings](docs/reference/settings.md) ·
[Contributing](CONTRIBUTING.md)

## Limits

By design, to stay bounded and work on a phone:

- **No shell.** It cannot run terminal commands or git, and it cannot start a
  program. The experimental [Scripts](docs/features/scripts.md) option (off by
  default) lets the agent run a small program that it writes, in a sandbox. The
  program reaches only the agent's read, search, web, and MCP tools, and the
  built-in ones cannot change your vault.
- **No stdio MCP.** Remote (HTTP) MCP servers only; it never starts a process.
- **No semantic search.** Search matches text, links, and properties only.

Approvals, Safe and YOLO modes, and `/undo`: [Security](docs/guide/security.md)
and [Daily usage](docs/guide/usage.md).

## Quickstart (5 minutes)

1. **Install.** *Settings → Community plugins → Browse →* "Agentic Chat".
   (Pre-releases: [BRAT](https://github.com/TfTHacker/obsidian42-brat) with
   `tardigrde/obsidian-agentic-chat`.)
2. **Connect a model.** *Settings → Agentic Chat → Models*: paste an
   [OpenRouter key](https://openrouter.ai/keys). The default,
   `deepseek/deepseek-v4.1-flash`, is what the eval suite runs on: cheap, fast,
   and good at tool use. Prefer local? Pick **Ollama** or an
   **OpenAI-compatible** gateway ([setup](docs/guide/setup.md)) — Chat
   Completions, or the Responses API (**API format: Responses**) for an
   endpoint that offers only `POST /responses`.
3. **Chat.** Click the ribbon icon (or run *Agentic Chat: Open chat*), open a
   note, and try:

```text
Summarize this note in 5 bullets and suggest 3 tags.
Find every note that mentions "Q3 planning" and list open action items with links.
Add `status: draft` to the frontmatter of every note in Inbox/.
```

Approve the diff, then run `/undo` to see it reverted. More prompts:
[Recipes](docs/guide/recipes.md).

## What leaves your device

| Data | Goes to | When |
| --- | --- | --- |
| Prompts, the notes a turn reads or attaches, tool results | Your model provider | Every turn |
| OpenRouter model catalog (no vault content) | openrouter.ai | Price cache missing or older than 3 days, or (OpenRouter) a model missing from it |
| Search queries, fetched URLs | Tavily / Brave / SearXNG and the target sites | Only with **Web access** on |
| Tool arguments | MCP servers you enabled | Only then |
| Trace metadata (prompts if you choose) | Your Langfuse / OTLP endpoint | Only with **Observability** on |

API keys and tokens live in Obsidian secret storage, not in `data.json`, apart
from a literal header in an MCP package and proxy credentials. Details:
[Privacy model](docs/guide/privacy.md). Security limits:
[Security](docs/guide/security.md).

## Desktop and mobile

Everything works on both, with three desktop-only exceptions:

- **Proxy support.** The plugin's HTTP proxy uses Obsidian desktop's Node networking path. On mobile, leave the plugin proxy fields empty and use the device, VPN, or network proxy.
- **MCP OAuth.** OAuth sign-in uses a localhost callback on desktop and an `obsidian://agentic-chat-mcp-oauth` callback on mobile. Providers that require localhost redirects still require Obsidian desktop sign-in (or bearer / static-header auth).
- **Agent plugin import from a vault folder.** GitHub URLs and archives work
  everywhere.

## Documentation

- Start: [Install](docs/guide/install.md), [Setup](docs/guide/setup.md),
  [Daily usage](docs/guide/usage.md), [Recipes](docs/guide/recipes.md),
  [Models](docs/guide/models.md), [Troubleshoot](docs/guide/troubleshoot.md),
  [FAQ and glossary](docs/guide/faq.md).
- Deeper: [Context and control](docs/features/context-and-control.md),
  [Skills, subagents, AGENTS.md](docs/features/agent-workflows.md),
  [Agent plugins](docs/features/agent-plugins.md),
  [Web, MCP, observability](docs/features/web-mcp-observability.md),
  [Scripts (experimental)](docs/features/scripts.md),
  [Auto mode (experimental)](docs/features/auto-mode.md),
  [Privacy](docs/guide/privacy.md), [Security](docs/guide/security.md).
- Reference: [Settings](docs/reference/settings.md),
  [Slash commands](docs/reference/slash-commands.md),
  [Vault tools](docs/reference/vault-tools.md).
- Upgrading: [1.0.0 release notes](docs/development/release-notes-1.0.0.md).

Searchable: [tardigrde.github.io/obsidian-agentic-chat](https://tardigrde.github.io/obsidian-agentic-chat/).

## Contributing

```bash
npm ci
npm run verify -- check --no-app   # the merge gate without Obsidian
npm run verify -- plan             # what your diff must pass
```

`npm run dev:vault` builds into a vault and watches (hot reload needs the hot-reload plugin in that vault). It needs a vault folder that has a `.obsidian` folder.

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. A change to the model or provider code needs a manual
`npm run verify:provider-live` run (live credentials required). Architecture, test
lanes, evals, and review: [docs/development](docs/development/index.md).
[ROADMAP.md](ROADMAP.md) lists planned work.

## Acknowledgements

- Built on the [pi](https://pi.dev) packages by Mario Zechner
  (`@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`), MIT.
- Vault tool, path-safety, exact-edit, search, and JSONL session patterns were
  adapted from [`lhr0909/pi-obsidian`](https://github.com/lhr0909/pi-obsidian)
  by Simon Liang (MIT / 0BSD).

## License

[MIT](LICENSE). Bundled dependencies and adapted code:
[third-party notices](THIRD_PARTY_NOTICES.md).
