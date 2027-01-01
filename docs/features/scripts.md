# Scripts (experimental)

A script lets the agent do a task that needs many tool calls in one step. The
agent writes a short program. The program reads your vault, the web, or MCP
tools, and gives back only the answer.

Use it for tasks such as:

- "How many notes in `Projects/` have each tag?"
- "List the open tasks in my journal notes, sorted by due date."
- "Which of my project notes have open tickets?" (with an MCP server)
- "What did I spend per category from March to May?"
- "How many days are left until each deadline in this table?"

It is also the agent's calculator: a program adds up a long list exactly, and a
language model does not.

Scripts are an [experiment](../adr/0018-experimental-features-are-outside-the-contract.md):
they can change or go away in any release.

## Turn it on

1. Open **Settings → Agentic Chat → Agent → Experimental**.
2. Turn on **Scripts (run_script)**.

The next turn has the `run_script` tool. If the toggle is off and you cannot
change it, the text under it says why (for example, the app has no Web
Worker).

## What a script can do

- Read notes and list, search, and inspect the vault (`read`, `vault_inspect`).
- Get the time (`current_time`).
- Search the web and fetch pages, when web access is on.
- Read PDF and Office files of your vault (`import_document`), and search text
  that the plugin stored (`artifact`). The plugin keeps the text of an imported
  file in its own folder, as it does without a script.
- Call MCP tools that the agent loaded with `search_tools`.

With the built-in tools, a script **cannot change your vault** and cannot read a
[private note](../guide/privacy.md#private-notes). To change notes, the agent
uses the normal tools after the script, and you approve each change as before.

An MCP tool is different: its server runs outside the plugin. If that server can
reach your vault folder, it can read or change your notes, private notes too.
The card says when a script uses an MCP tool.

A [subagent](agent-workflows.md) can run scripts too, with the read-only tools it
has. It cannot ask you: when a tool of its script asks, the script does not run.

A script can call only the tools that it named before the run. A script that only
calculates names no tool.

## The card

Before a run, the agent names the tools the script will use. If one of them
asks under your approval rows, or the **Run script** row asks, one card shows:

- the summary of the script,
- one row per tool, with what it can reach (for example, "Sends search
  queries to Tavily", or "may change anything its server can reach" for an
  MCP tool that is not marked read-only),
- a warning, when the script can read notes and also use the web or an MCP
  tool: it can then send text from your notes and documents to that service,
- the source, folded.

**Allow** runs the script. **Allow in this chat** also skips the card for those
tools for the rest of the chat. **Deny** stops the script before any tool
runs. If every tool is allowed, no card shows.

A Deny row for a tool always wins: the script does not run.

## In the chat

The script shows as one step with its summary. Open it to see the tools, the
source, and each call it made, with the calls that failed.

## Limits

| Limit | Value |
| --- | --- |
| Run time | 120 seconds |
| Tool calls | 200 per run |
| Web searches | 10 per run |
| Page fetches | 20 per run |
| Document imports | 20 per run |
| Result to the model | 20,000 characters |

**Stop** ends a script at once. The chat stays usable while a script runs,
because the program runs in a separate worker.

## Phone

Scripts also run in Obsidian Mobile, on a real phone.
