# Scripts (experimental)

A script lets the agent do a task that needs many tool calls in one step. The
agent writes a short program. The program reads your vault, the web, or MCP
tools, and gives back only the answer. It can also change many notes, with one
card for all the changes.

Use it for tasks such as:

- "How many notes in `Projects/` have each tag?"
- "List the open tasks in my journal notes, sorted by due date."
- "Which of my project notes have open tickets?" (with an MCP server)
- "What did I spend per category from March to May?"
- "How many days are left until each deadline in this table?"
- "Move every finished project to `Archive/` and set `archived: true` in it."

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
- Call MCP tools that the agent loaded with `search_tools`. Calls that change
  something wait for the card, see [MCP calls](#mcp-calls-that-change-something).
- Plan changes to your vault: new notes, edits, properties, moves, deletes of
  single files, and downloads. See [Changes](#changes).

A script cannot read or change a
[private note](../guide/privacy.md#private-notes). It also cannot do what
`/undo` cannot take back: delete a folder, or delete an image or another binary
file.

An MCP tool is different: its server runs outside the plugin. If that server can
reach your vault folder, it can read or change your notes, private notes too.
The card says when a script uses an MCP tool.

A [subagent](agent-workflows.md) can run scripts too, with the read-only tools it
has. It cannot ask you: when a tool of its script asks, the script does not run.

A script can call only the tools that it named before the run. A script that only
calculates names no tool.

## Changes

A script never changes your vault while it runs. It makes a list of changes.
When the program has ended, **one card shows the whole list**, before the first
change:

- the number of changes of each kind,
- every change, by kind. Deletes, replaced notes, and downloads are always open,
- the text difference of an edit or a new note, when you open its row.

**Allow** makes the changes, one after the other. **Deny** changes nothing.

For a short list, **Allow small script edits in this chat** skips this card for
the next scripts, for up to 10 changes each. A list with a delete or a download
always shows the card.

If your approval rows or YOLO mode allow every change in the list, no card shows,
as for a direct change. A Deny row for a tool always wins.

The changes are made by kind: first texts and properties, then deletes, then
moves, then downloads. One note can get one change of its text or properties and
one move. A new note is written at its last path.

- If a note of the list changed while the card was open, nothing is changed. The
  agent can run the script again.
- If a change fails, the changes after it are not made. A failed download does
  not stop the others.
- **Stop** ends the work after the change that is being made. The step and the
  agent's answer say how many changes were made, for example "14 of 30 changes
  made".

**One `/undo` takes back all note changes of one script.** It keeps a note that you
changed afterwards, and says so. If one change cannot be taken back now (for
example, a new note is at the old path), the others are still taken back, and the
next `/undo` tries the rest again.

### MCP calls that change something

Some MCP tools change things on their server, for example "create a ticket". When
the server marks a tool so, a script only plans its calls. The same card shows
each call with every value, also the empty ones. **Nothing can take such a call
back**, so these calls are sent last, and only when all other changes were made.
The answers of the server (for example, the number of the new ticket) go to the
agent after the script.

Many servers give no mark. A script calls such a tool while it runs, because it
may need the answer. The card before the run asks for it, and says that the tool
may change anything its server can reach.

## The card before a run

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

A tool that changes notes, and an MCP tool that its server marks as changing
something, does not ask here. Its changes ask later, with their own card.

## In the chat

The script shows as one step with its summary. Open it to see the tools, the
source, each call it made, with the calls that failed, and the changes that were
made.

## Limits

| Limit | Value |
| --- | --- |
| Run time | 120 seconds |
| Tool calls | 200 per run |
| Web searches | 10 per run |
| Page fetches | 20 per run |
| Document imports | 20 per run |
| Changes | 200 per run |
| Downloads | 20 per run |
| Result to the model | 20,000 characters |
| Answers of planned MCP calls to the model | 1,000 characters each, 10,000 together |

**Stop** ends a script at once. The chat stays usable while a script runs,
because the program runs in a separate worker.

## Phone

Scripts also run in Obsidian Mobile, on a real phone.
