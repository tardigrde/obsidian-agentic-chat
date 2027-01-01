# Vault tools

Tool paths are vault-relative; the plugin rejects absolute paths and `..` escapes.

Paths that match an **Ignored paths** rule stay out of listings and search results, and a direct read or change fails with a message that the path is private.

## Read-only tools

| Tool | What it does |
| --- | --- |
| `read` | Read a note, bounded by `startLine` and `endLine`, or by a start line `offset` and a line `limit`. |
| `vault_inspect` | Actions: `list` (a folder), `search` (file names and contents; a hit in frontmatter or a fenced code block is marked `(frontmatter)` or `(code block)`), `active_note`, `local_graph` (link neighborhood, and the links that have no note), `properties` (YAML frontmatter). |

Read-only tools need no approval; an explicit per-tool ask or deny still applies.

## Mutating tools

| Tool | What it does |
| --- | --- |
| `write` | Create or overwrite a note. |
| `edit` | Replace exact strings in a note. |
| `set_properties` | Write YAML frontmatter through Obsidian APIs. |
| `rename` | Rename or move a note; inbound wikilinks and backlinks are preserved. |
| `delete` | Move a note or folder to trash. A non-empty folder needs `recursive:true`, which asks even in YOLO unless deletes are allowed per tool. If the system trash does nothing, the vault `.trash` is used; if that fails, the file is removed permanently and the result says "bypassed trash". |

`write`, `edit`, and `set_properties` refuse binary files. Undo of a rename refuses when a new file sits at the old path. It also restores the exact text of the notes whose links the rename changed; a note that you changed since keeps your text, and only its links are updated. Undo of a download removes the file, unless it changed since.

Mutating tools follow the approval policy. A call that cannot work (the delete target is not there or is a non-empty folder without `recursive:true`, a rename onto an existing file, a write onto a folder, an edit that applies nothing) shows no approval card. The step row shows the reason and counts as failed, and the model reads the same reason. If a tool is set to Deny, you see the denial, not the reason the call could not work. `/undo` reverts an edit, write, rename, single-file delete, or empty-folder delete; it cannot revert a recursive non-empty-folder delete or a binary file delete, and it says so.

## Other tools you will see as steps

These load on every turn:

| Tool | What it does |
| --- | --- |
| `ask_user` | Inline clarification prompt; the answer steers the run. |
| `subagent` | Delegates recon to the read-only Explorer; can check, continue, or stop it. Children cannot start subagents. |
| `skill` | `name` returns a skill's instructions; `name` with `path` reads a file in its folder. The old `action` argument (`read`, `read_file`) still works. Read-only. |
| `artifact` | Inspect large tool outputs kept out of context: `action=list`, `search`, `read`, or `export`. Read-only. |
| `web_search` / `fetch_url` / `download_file` | Opt-in web tools; see [Web, MCP, and observability](../features/web-mcp-observability.md). |
| `current_time` | Local date, time, weekday, and time zone; the system prompt has no date. Read-only. |
| `search_tools` | Load deferred tools (below) by task or name. Read-only. |
| `run_script` | Experimental, off by default. Runs a program that calls other tools and returns only its answer. Its changes to the vault show on one card before the first change. The Explorer has it too, without a card. See [Scripts](../features/scripts.md). |

## Deferred tools

The model sees these only after `search_tools` loads them, which keeps the tool list small. A loaded tool stays for the session with its approval policy. An unloaded call fails once with "not found" and loads for the next step.

| Tool | What it does |
| --- | --- |
| `import_document` | Extract PDF, EPUB, DOCX, PPTX, or XLSX text into artifacts with citations. PDFs use the pdf.js that Obsidian ships; a PDF over 50 MB (20 MB on mobile), or one whose text is unreadable (custom font encodings, scans), is refused, not stored. |
| `diagnostics` | Checks the state of Agentic Chat: each problem with its fix, then model, cost, plugins, MCP servers with the kind of failure and the status code, and the MCP tools your filter hides. The same data as `/doctor`, for the model only. It leaves out the error of your last message, the full error text of a server, keys, URLs past the host, and ignored paths. A name that you or an MCP server chose is shown as it is, except: an ignored path is hidden, a saved key is cut out, a run of 8 or more characters with a digit that it shares with a saved key or a server's headers or address is cut out, and a web address in it ends at the host. Keys and paths are found as you typed them, percent-encoded, or with their accents stored in another form. Other disguises are not found. Read-only. |
| `mcp__<id>__<tool>` | Opt-in remote MCP tools behind the approval gate. |
