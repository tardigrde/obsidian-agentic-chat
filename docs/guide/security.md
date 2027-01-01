# Security

What stops the agent from doing harm, and where those limits end. It reaches
vault files through Obsidian's API, the web only with **Web access** on, and
remote MCP servers you enable. It has no shell and cannot start a process.
It runs no code, except with the experimental [Scripts](../features/scripts.md)
option (off by default): then a program that the agent writes runs in a sandboxed
interpreter. Egress: [Privacy model](./privacy.md).

## What asks first

Writes, edits, renames, deletes, frontmatter changes, and `download_file` ask
first, and MCP tools ask unless you allow the server or tool. Reads and search
run without asking, as do `web_search` and `fetch_url` with **Web access** on.
The Explorer subagent runs too, but it cannot ask, so a call that needs approval
is denied.

Set **allow**, **ask**, or **deny** per tool; the subagent row offers all three
too, and **ask** shows an approval card before it dispatches. A per-tool **deny**
always wins, and an MCP tool's own setting replaces its
server setting, so an allowed tool runs even when its server is set to deny.
A denied tool is not sent to the model at all: the agent does not see it, and
its system prompt names it as turned off by your settings, so it can tell you
what to change. A change takes effect on the next message.

**YOLO** approves most calls. A per-tool or MCP server **deny** still refuses,
and a per-tool **ask** or a recursive folder delete still ask unless you allow
that tool. The plugin returns to Safe
on every start, and a per-tool **allow** skips the card. There is no setting that
allows every change at once. **Allow in this chat** on a
card skips it for that tool until the chat ends or you switch to Safe; it never
changes your settings, and a per-tool **deny** still wins.

The agent's file tools never change the plugins folder, and a recursive delete is
refused when the folder holds ignored or protected content.

**Auto** (experimental, off by default) skips the card when a small model is sure
that you asked for the change. It can be wrong, also when a page or a note tries to
fool it. See [Auto mode](../features/auto-mode.md).

## Prompt injection

A note, web page, or MCP result can contain text that gives the agent orders. The
plugin marks tool output as untrusted data and tells the model not to follow it.
**That is an instruction to the model, not a barrier.** A model can still be
fooled.

- Read the approval card before you allow a change, above all after reading
  content from other people.
- If you edit a note while its write approval card waits, the write is
  refused when you allow it. Your edit stays. The agent reads the note
  again and proposes a new change.
- Calls that run without a question can send data out: with **Web access** on, a
  fooled model can put note text into a search query or URL. Turn web access and
  MCP off when unused, or set the web tools to **ask**.
- Keep secrets out of the vault (or list them under **Ignored paths**), and avoid
  YOLO mode while web access or MCP is on.

## Known limits

- `fetch_url` and `download_file` refuse local and private addresses, by host
  name. This does not stop DNS rebinding. Obsidian's request API follows
  redirects itself, has no option to stop them, and does not report the final
  URL, so the allowed hosts list and the private-address check apply to the
  URL the agent asked for, not to where a redirect ends. Use the allowed hosts
  list only with sites you trust not to redirect elsewhere.
- `/undo` covers this conversation's vault changes since you opened it; a reload
  clears it. It does not undo recursive deletes, changes to binary files, or what
  an MCP server did. All note changes of one script are one `/undo`.
- An agent package is data, not code, but its skill text reaches the model and
  its MCP server receives what the agent sends; install trusted packages only.

## Report a problem

Open an issue on [GitHub](https://github.com/tardigrde/obsidian-agentic-chat/issues)
without keys or private notes. Security problems: [SECURITY.md](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/SECURITY.md).
