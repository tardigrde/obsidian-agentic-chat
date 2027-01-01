# Feature map

Agentic Chat is a sidebar chat panel (`ItemView`): streaming answers, one activity line per turn, session tabs, and approval-gated vault edits.

## Core chat

- Native Obsidian `ItemView`, streaming output, and Obsidian Markdown rendering (callouts, Mermaid diagrams).
- One activity line per turn; click it for each tool step.
- Reasoning tokens in a collapsible section, when the model sends them.
- Session tabs: history, rename, delete, export, clear.

## Vault work

- Read, write, and edit notes; an edit replaces exact strings.
- `vault_inspect` lists folders, searches paths and contents, and reads the active note, the local link graph, and YAML frontmatter; `set_properties` writes frontmatter through Obsidian APIs.
- Rename keeps backlinks.
- Trash-safe deletes: files and folders go to trash. A non-empty folder needs `recursive:true`, which asks even in YOLO unless deletes are allowed per tool.

## Agent workflows

- `ask_user` for inline clarification, Safe and YOLO approval postures, and a gitignore-style ignore list.
- `/undo` reverts the latest vault change; auto-compaction and `/compact [instructions]` keep context in bounds.
- Token, cost, next-request estimate, cost alert, and spend-cap readouts.
- Enter steers the turn, **Queue** holds messages until the turn ends, and **Stop** then send replaces the turn; `/effort` sets reasoning effort.

## Document import

- PDF, EPUB, DOCX, PPTX, and XLSX files become source artifacts; `import_document` extracts text with provenance and citation anchors, and `artifact` reads or searches the chunks.

## Extensibility

- [Agent workflows](agent-workflows.md): `AGENTS.md` standing instructions, skills, subagents.
- [Agent plugins](agent-plugins.md): packages in `.agentic-plugins/` (Agent Plugins 1.0.0) that add skills and MCP servers.
- Built-in self-knowledge skill and a read-only Explorer subagent.
- Optional web search, URL fetch, Streamable HTTP MCP tools, and OTLP or Langfuse export.
- Artifacts hold large tool outputs; `skill` reads full skill content; `search_tools` loads deferred tools (MCP, `import_document`, `diagnostics`).
- [Scripts](scripts.md) (experimental, off by default): one program calls many tools and returns only the answer. One card lists all its changes before the first one.
- [Auto mode](auto-mode.md) (experimental, off by default): a small model checks if you asked for a change, and skips the card when it is sure.
