# Slash commands

The plugin handles slash commands itself: the command word is not sent as a message. `/skill`, `/agent`, `/init`, and `/compact` make a model request.

- `/new`: Start a new conversation.
- `/sessions [clear --confirm]`: Browse, search, reopen, rename, or delete conversations; deleted ones go to the vault `.trash`, and `clear --confirm` moves all in scope there.
- `/model`: Switch the model or the [profile](../guide/models.md#profiles) of this chat and save it with the chat. The Models settings tab sets only what new chats use. For Ollama, `/model` lists the profiles; set the model in Settings, then pick the profile to move this chat to it.
- `/effort [choice]`: Set this chat's reasoning effort (`default`, `off`, or a level the model offers), saved with the chat (see [Settings](settings.md#agent)). It persists across messages.
- `/compact [instructions]`: Summarize older turns now; optional instructions guide the summary.
- `/init [instructions]`: Create or update the vault standing-instructions file (`AGENTS.md`, else `CLAUDE.md` or `GEMINI.md`); optional text guides it.
- `/skill [name] [args]`: Run a vault skill.
- `/<skill-name>`: Run a skill when no built-in command has that name. A removed command shows its replacement; other command-like words show "Unknown command"; a path like `/home/me/notes` goes to the model.
- `/agent [name] [task]`: Delegate a task to a subagent. Without arguments, opens a picker.
- `/undo`: Undo the last vault change the agent made. A reload or a session switch clears the undo history.
- `/usage`: Show token and cost totals.
- `/export [text|json]`: Save this conversation in the vault as a Markdown note (`text`, the default) or a `.jsonl` transcript (`json`).
- `/doctor`: Health check: problems first, each with a fix; then model, mode, thinking, context, and cost (with subagents), then folded detail sections (model capabilities with their sources, plugins, MCP, tools, debug). It saves a code-and-count summary (no names or URLs) for bug reports.
- `/help`: List available commands.

Enter, Shift+Enter, **Queue**, and **Stop** are composer controls; see [Real-time controls](../guide/usage.md#real-time-controls).
