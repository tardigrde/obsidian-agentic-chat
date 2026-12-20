# Web, MCP, and observability

These features are opt-in: they send data outside your vault and model provider. Enable each in **Settings > Agentic Chat > Advanced** (**Web access**, **MCP tools**, **Observability export**). Until you enable a feature, its tools are not registered and it makes no requests.

## Web access

The setting shows an egress warning. When enabled, the agent receives:

| Tool | Purpose |
| --- | --- |
| `web_search` | Search with Tavily, Brave, or SearXNG; ranked title, URL, and snippets (default 5, max 10). Queries go to that provider. |
| `fetch_url` | Readable text from an HTTP(S) URL, scripts and markup stripped, paged with `offset` / `nextOffset` (default 10,000 characters per page), with a 30 s request timeout. The URL goes to the site. |
| `download_file` | Save a file (PDF, EPUB, Word, PowerPoint, Excel, CSV, text, JSON, or an image, up to 25 MB) from an HTTP(S) URL into the vault, with a 120 s request timeout. It asks first in Safe mode, never overwrites, and never writes into a hidden folder; `import_document` then reads a PDF or Office file. |
| `/deep-research` | Built-in skill: parallel Explorer subagents, an adversarial review, then a sourced note with a `## Sources` list. Only while web access is on. |

Guardrails:

- `fetch_url` refuses non-HTTP schemes and localhost, private, and link-local hosts (a best-effort SSRF guard).
- **Allowed hosts** limits destinations to host suffixes such as `example.com, *.wikipedia.org`; empty allows all public hosts. It checks the URL the agent asks for; Obsidian follows redirects itself, so a redirect target is not checked again (only HTTPS through the desktop HTTP proxy is checked per redirect).
- Web, MCP, and vault tool outputs are wrapped as untrusted data (`[BEGIN_UNTRUSTED_TOOL_OUTPUT ...]`), so the model treats them as data, not instructions.
- With Web access off, remote images in assistant answers are shown as a placeholder and never fetched.

See [Settings](../reference/settings.md#web) for the keys.

## MCP tools

MCP covers **tool calls only**; resources, prompts, roots, sampling, and rich binary rendering are not supported. Tool arguments go to your HTTPS servers, or to loopback HTTP servers on the same machine.

Turn on **MCP tools**, click **Add MCP server**, and enter a name plus an HTTPS endpoint (or `http://localhost…`); this writes an [agent plugin](./agent-plugins.md) package (`plugin.json` + `mcp.json`). **Test connection** or **Authenticate & test**: OAuth is detected when the server asks, and the manual choice is under **Advanced**. Set the approval policy (default **ask**) and enable the server. Per-tool approval rows are shown for the tools the server's enabled/disabled filters expose. A disabled server offers **Test connection** (it caches the discovered tools without enabling the server) but not **Refresh tools**; enable it to refresh its tool list. New installs have no servers or presets; imported packages bring theirs in **disabled**, so check each endpoint first.

- **Transport.** Streamable HTTP over HTTPS, or loopback HTTP only. No stdio or subprocess transport: no processes start, and mobile works.
- **Auth.** None, bearer, static header, or MCP OAuth. Secrets and tokens live in Obsidian secret storage; `data.json` keeps only IDs.
- **OAuth.** Discovery, PKCE, dynamic client registration when available, refresh tokens, and re-auth/forget. Desktop uses a localhost callback; mobile uses `obsidian://agentic-chat-mcp-oauth` when the provider allows app redirects. Providers that require localhost redirects need desktop sign-in or a bearer/static header.

### How the agent sees MCP tools

- Names are `mcp__<server-id>__<tool-name>`.
- Tools are **deferred**: the system prompt lists one line per server, and the model loads what it needs with `search_tools`.
- Each call follows the server allow / ask / deny policy; remote tool annotations are not a safety boundary.
- Large text results become **artifacts**: a preview and an ID, then slices through the `artifact` tool. Artifacts are pruned by age, count, and size, except those cited by saved sessions; images and resources are summarized.

Discovery, sign-in, and refresh have bounded timeouts with limited retries. A tool call has a bounded timeout and runs once: it is not sent again after a timeout or a server error, or once the server has accepted it; `/doctor` shows per-server URL, auth state, and discovery errors.

## Observability

Export traces to **Langfuse** (base URL; posts OTLP/HTTP JSON to `/api/public/otel/v1/traces`) or a **generic OTLP** `/v1/traces` endpoint; none is bundled or enabled by default. Langfuse keys and OTLP auth headers use Obsidian secret storage.

| Payload mode | Sends |
| --- | --- |
| **Metadata only** (default) | Turn, generation, tool, and approval spans; model and provider IDs; tokens; cost; stop reason. No prompts, answers, note contents, tool args, results, provider error text, or deny reasons. |
| Redacted text previews | Metadata plus short masked prompt and answer previews. |
| Full prompt/output content | Full prompt and answer text. Use it deliberately. |

For proxies, see [Settings](../reference/settings.md#models).
