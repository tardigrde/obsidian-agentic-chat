# Slash commands

The plugin handles slash commands itself; the command word is not sent as a message. `/skill`, `/agent`, `/init`, and `/compact` then make a model request.

| Command | What it does |
| --- | --- |
| `/new` | Start a new conversation. |
| `/sessions [clear --confirm]` | Browse, search, reopen, rename, or delete past conversations. A deleted conversation goes to the vault `.trash`. `clear --confirm` moves all conversations in the current scope there. |
| `/model` | Switch model. Shift actions apply a next-prompt-only override where supported. For Ollama, set the model in Settings. |
| `/effort [level]` | Set reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; the last two only on models that offer them). The level persists across messages. |
| `/compact [instructions]` | Summarize older turns now. Optional instructions are passed to the compaction request. |
| `/init [instructions]` | Create or update the vault standing-instructions file (`AGENTS.md`, falling back to `CLAUDE.md` or `GEMINI.md` at the vault root). Optional text guides the update. |
| `/skill [name] [args]` | Run a vault skill. |
| `/<skill-name>` | Run a skill directly when no built-in command has that name. A removed command shows its replacement. Another word that looks like a command shows "Unknown command". Text such as a path (`/home/me/notes`) goes to the model. |
| `/agent [name] [task]` | Delegate a task to a subagent. Without arguments, opens a picker. |
| `/undo` | Undo the last vault change made by the agent. A reload or a session switch clears the undo history. |
| `/usage` | Show token and cost totals. |
| `/export` | Save this conversation as a Markdown note in the vault. |
| `/doctor` | Health check: problems first (each with a fix), then model, mode, context, and cost (subagents included), then folded sections for the session, plugins, MCP, tools, and debug events. It also saves a small summary (codes and counts, no names or URLs) to the session for bug reports. |
| `/help` | List available commands. |

## Composer paths

These controls are not slash commands:

| Control | What it does |
| --- | --- |
| Enter while idle | Send the text as a new turn. |
| Enter while the agent responds | Steer the active turn. The text arrives after the current model turn finishes. If the run ends first (Stop, the spend cap, the loop guard), the text comes back to the composer. |
| Shift+Enter | Insert a newline in the draft. |
| **Queue** | Hold the draft until the active turn ends. The draft stays editable. |
| **Stop**, then send | Replace the turn with the draft. |
