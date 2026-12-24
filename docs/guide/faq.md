# FAQ and glossary

## FAQ

### Is my vault uploaded somewhere?

No. Only what the agent reads in a turn (attached notes, notes it opens, tool
results) goes to your model provider; Ollama keeps it on your machine. Web, MCP,
and observability send data only after you enable them. See
[Privacy model](./privacy.md).

### Can the agent delete or wreck my notes?

Not silently. Mutating tools ask by default and show a diff. Deletes go to trash,
or are permanent if no trash works ("bypassed trash"). `/undo` reverts the last
write, edit, rename, frontmatter change, or single delete in this chat only. YOLO
still asks for recursive folder deletes, which cannot be undone; keep backups.

### How do I keep it out of private notes?

Add globs to *Settings → Agent → Ignored files*, for example `Private/`,
`*.secret.md`, or `**/diary/**`. Matching files are left out of lists and search,
and direct access fails as private. Exceptions: the instructions file
(`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) is sent every turn, and images you attach
are sent.

### Can I use Claude, GPT, Gemini, or another model?

Yes, through OpenRouter (any tool-capable model) or an **OpenAI-compatible**
endpoint. Strict routing hides models with no zero-retention endpoint; see
[Choosing a model](./models.md#privacy-and-model-choice).

### What does it cost?

The plugin is free; you pay your provider per token. A typical eval task costs
about $0.002 with the default model. `/usage` shows the total, and a **Spend cap per
conversation (USD)** stops at a limit when the plugin knows the price. See
[What a session costs](./models.md#what-a-session-costs).

### Where are my conversations stored?

As JSONL files in `.obsidian/plugins/agentic-chat/sessions/`. `/sessions` browses,
renames, deletes, and clears them; `/export` saves one as a Markdown note or, with
`/export json`, a `.jsonl` transcript
([what it holds](usage.md#sessions-and-long-chats)).

### Why didn't the agent see a file I just added?

If you made it outside Obsidian (for example a skill in a dot-folder), the index
may be stale. Restart Obsidian. See [Troubleshoot](./troubleshoot.md#skills).

### Can I run local MCP servers (stdio)?

No. MCP uses Streamable HTTP (HTTPS for remote servers, plain HTTP only for
loopback), which keeps the plugin unable to spawn processes. Run a local HTTP
server on `localhost` instead.

### The agent is going in circles. How do I stop it?

Press **Stop** (or Escape in the composer). A turn also stops on the loop guard or
at the spend cap; there is no turn cap. To redirect without stopping, type and
press Enter while it works.

## Glossary

| Term | Meaning |
| --- | --- |
| **Agent** | The model plus a loop that calls tools until done. |
| **Tool call / step** | One action (`read`, `edit`, …); click the activity line for details. |
| **Approval gate** | Allow / ask / deny row per tool or MCP server. A row wins over the mode. |
| **Safe / YOLO** | Composer switch: Safe asks before a change; YOLO auto-approves changes, except a per-tool Ask/Deny, an MCP server Deny, and recursive deletes. |
| **Steering** | A message sent while the agent works; it arrives after the current turn. |
| **Standing instructions** | `AGENTS.md` (`CLAUDE.md` / `GEMINI.md`) at the vault root, in every turn. |
| **Skill** | A `SKILL.md` with reusable instructions; the model sees only its name and description until invoked. |
| **Agent plugin** | A `.agentic-plugins/` folder bundling skills and MCP servers ([spec](https://agent-plugins.org)); not an Obsidian plugin. |
| **MCP** | Model Context Protocol; tools on external servers, shown as `mcp__<server>__<tool>`. |
| **Subagent / Explorer** | A child agent with its own context; Explorer does read-only recon. |
| **Artifact** | A large tool output stored outside the chat; read slices with the `artifact` tool. |
| **Deferred tool** | Loaded on demand via `search_tools`: MCP tools, `import_document`, and `diagnostics`. |
| **Compaction** | Summarizing older turns (auto at 80%, or `/compact`). |
| **Context window** | Tokens the model sees at once; the composer ring shows fill. |
| **Effort** | Reasoning effort (`default`, `off`, `minimal` … `max`); more effort, more tokens. |
| **ZDR** | Zero data retention: OpenRouter uses only endpoints that store nothing. On by default. |
