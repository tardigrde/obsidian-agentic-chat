# Security

What stops the agent from doing harm, and where those limits end. For what data
leaves your device, see the [Privacy model](./privacy.md).

## What the agent can reach

- Vault files, through Obsidian's vault API.
- The web, only with **Web access** on.
- Remote MCP servers, only the ones you enable.

The agent has no shell, runs no code, and cannot start a process. (On desktop, the plugin itself opens your browser for MCP sign-in.)

## What asks first

| Call | Default |
| --- | --- |
| Write, edit, rename, delete, frontmatter, `download_file` | Asks |
| MCP tools | Ask, unless you set the server or the tool to allow |
| Read and search in the vault | Runs |
| `web_search`, `fetch_url` (with **Web access** on) | Runs |
| Explorer subagent | Runs. It cannot ask you, so a call that needs approval is denied |

You can set **allow**, **ask**, or **deny** per tool (the subagent row has allow and deny only). A per-tool **deny** always
wins. For an MCP tool, its per-tool setting replaces the server setting, so a
tool set to allow runs even if its server is set to deny.

These turn the question off:

- **YOLO** mode approves most calls. A per-tool **ask** or **deny** still
  applies. A recursive folder delete still asks, unless you set the delete tool
  to allow. Every start of the plugin returns to
  Safe.
- An **allow** policy, or **Always allow** on an approval card.

The agent's file tools never change the plugins folder (installed agent plugins
and skills). A recursive delete is refused when the folder holds ignored or
protected content.

## Private notes

Notes that match **Ignored paths** are hidden from the agent and blocked before
an approval card appears. With a tag or property rule, a note in a hidden folder
counts as private, because Obsidian does not index it. The [exceptions](./privacy.md#private-notes): your
instructions file and images you attach yourself.

## Prompt injection

A note, a web page, or an MCP result can contain text that tries to give the
agent orders. The plugin marks tool output as untrusted data and tells the model
not to follow it. **This is an instruction to the model, not a barrier.** A model
can still be fooled.

What this means for you:

- Read the approval card before you allow a change, above all after the agent
  read content from other people.
- Calls that run without a question can send data out. With **Web access** on, a
  fooled model can put note text into a search query or a URL. Turn web access
  and MCP off when you do not need them, or set the web tools to **ask**.
- Keep secrets out of the vault, or list them under **Ignored paths**.
- Avoid YOLO mode while web access or MCP is on.

## Known limits

- `fetch_url` and `download_file` refuse local and private addresses. The check
  is made on the host name of the URL. It does not stop DNS rebinding, and a
  redirect followed by Obsidian's request API is not checked again.
- `/undo` covers the vault changes of the current conversation since you opened
  it. A reload of Obsidian clears this history. It does not undo recursive deletes, binary files, or downloads.
- An agent package is data, not code. Its skill text still reaches the model, and
  its MCP server receives what the agent sends it. Install packages you trust.

## Report a problem

Open an issue on
[GitHub](https://github.com/tardigrde/obsidian-agentic-chat/issues). Do not put
keys or private notes in it. Report a security problem privately: see
[SECURITY.md](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/SECURITY.md).
