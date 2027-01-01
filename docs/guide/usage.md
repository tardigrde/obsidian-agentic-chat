# Daily usage

Open Agentic Chat from the ribbon icon or the **Agentic Chat: Open chat**
command.

## Send prompts

The agent is told which note is active, any text you selected, and which other
notes are open. It gets paths only, not note text: it reads what it needs with
line ranges or search, so a long note does not cost tokens every turn. Ignored
notes and the root `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` are never named.
Add text yourself with `@note`, `@note#heading`, `@note^block-id`, the paperclip,
images (PNG, JPEG, GIF, WebP) for models that accept them, drag and drop, the
Obsidian context menus, or **Send selection or note to chat** (set a hotkey): it
adds the selection with line numbers, or the note, and nothing sends until Enter.
A binary file (for example PDF, DOCX, or ZIP) that you attach by `@` is sent by
reference, never pasted in as decoded bytes.

In the `/` menu, Enter or a click runs the highlighted command at once. Tab only
completes it, so you can type arguments.

## Watch tool calls

Tool calls render inline; expand one for arguments, results, and timing.
Long-press a truncated path or a source chip on a phone to see its full path;
tap a step's path to show it too.

While you wait for the model, the line shows the time waited. When a request
fails and is retried, it also shows the attempt and a short reason. If a change
did not run (you stopped or denied it, or a reload ended the turn), the line is
orange and says how many did not run.

Mutating calls follow the approval policy. When a call is set to **ask**, an
approval card appears below the activity line with the full arguments and a
line-level diff where one applies (red removed, green added): **Allow**,
**Allow in this chat**, or **Deny** with an optional reason. A folder delete
shows how many items it removes and marks a recursive delete. Enter allows; Esc
starts the deny; **Cancel** in the reason box closes it and keeps the card
open. If the approval is in another tab, the card waits there. If the path is
not allowed, the call fails before any approval card and says why.

## Switch models

Click the model pill or run `/model` to change the model for this chat only.
To use another provider or server, choose **Switch profile…** at the top of
that list. For Ollama, the list shows the profiles at once. The choice is saved in the chat and survives a reload; other
open chats and the next new chat keep theirs. **Settings → Models** sets only
what new chats use. If a chat's profile is deleted or has no API key, the pill
says **Pick a profile** and the chat sends nothing until you do. The default
profile without a key is different: the chat asks you to add the key. Alt+click the
pill cycles this chat's reasoning effort, and `/effort [level]` sets it; the
effort is saved with the chat too. See [Choosing a model](./models.md).

## Safe and YOLO modes

**Safe** asks before every change. **YOLO** auto-approves changes until you
switch back to **Safe**. Switching to YOLO asks once to confirm; check **Don't
ask again** to skip that question. The switch is locked while a turn is starting
or running, so a turn keeps the mode it started under. A per-tool **Ask** or
**Deny** still applies in YOLO, and so does an MCP server **Deny**. An MCP server
set to **Ask** (the default) runs without asking. A recursive folder delete still
asks unless the delete tool is set to Allow. To keep the agent from changing
anything, set the change tools to **Deny** under **Agent > Approval gates >
Per-tool overrides**.

The experimental [Auto mode](../features/auto-mode.md) sits between the two: it
skips the card when a check is sure that you asked for the change.

## Sessions and long chats

Each chat is a session, saved as JSONL in the plugin folder. Your open tabs come
back after a reload or an Obsidian restart (a tab with no message is not kept,
and a saved tab that cannot load is named in a notice). Up to five tabs sit in
the header row; `+` opens a new one. A tab shows its number until you name it:
double-click it (long-press on a phone), or use **Rename current tab**. The tab
menu hides **Close current tab** while only one tab is open. `/new` starts a
conversation in the current tab;
`/sessions` browses, searches, reopens, renames, deletes (with confirmation), and
clears sessions. A session you reopen gets its own tab; if a tab already has it, the view switches there, and an empty tab is
reused. With five tabs open, it replaces the current tab. Deleting a session that
is open in another tab resets that tab to a fresh conversation, and a failed
new-tab creation starts fresh rather than reopening another tab's session. If a
turn fails in a background tab (for example the spend cap), its error shows when
you switch back to that tab.

Known limit: rename a session in its own tab. If two tabs have the same session
open and you rename it in the other tab while the open tab is sending, the newest
message can disappear from the transcript on reload. The file still holds the
message.

Long sessions compact older turns before the context window fills. Run
`/compact [instructions]` to summarize now; the text tells the summary what to
keep. An empty or cut-off summary is not committed. After a failed or no-gain
automatic compaction, the chat backs off until the conversation grows and shows
one notice; `/compact` still tries at once. Closing a tab cancels a compaction
still in progress, so a reopened conversation keeps the turns sent after it.
`/usage` shows tokens and cost. Editing an earlier prompt keeps the cost already
billed in the conversation total. If a conversation file has damaged lines, they
are skipped and one notice names how many.

`/export` saves the conversation in the `Agentic Chat Exports` folder:

- `/export` or `/export text`: a Markdown note that you can read. Each answer is
  one section, with its text and steps in order; a step names its note, search or
  script. A subagent report has its own section.
- `/export json`: the raw transcript, a `.jsonl` file. It holds the full text of
  every note the agent read. It is in a normal vault folder, so the agent can
  read it again. Obsidian hides `.jsonl` files unless **Detect all file
  extensions** is on, and Obsidian Sync skips them unless other file types are
  synced.

Do not downgrade, compact with an older version, and upgrade again when a
stopped subagent is in the session. Its spend can then count twice in `/usage`
and the spend cap. The conversation text does not change.

## Real-time controls

- Enter while the agent is idle sends a new turn.
- Enter while it responds steers the active turn; the text arrives after the
  current model turn. If the run ends first (Stop, loop guard, spend cap), it
  returns to the composer.
- Shift+Enter inserts a newline. On a phone Return inserts a newline and only
  **Send** sends.
- Up/Down recalls prompts you sent in this conversation, including after a
  reload.
- **Queue** holds the message until the turn ends. It shows in the chat as a
  dashed bubble, with its attached notes. Queue as many as you like: they are
  sent in order, one turn each. The pencil puts a message back in the composer,
  and the X deletes it (Up brings the text back).
- **Stop** ends the turn. Send a new message after Stop to replace the turn.
- After Stop, an error, the spend cap, or a new conversation, no queued message
  is sent and the texts go back to the composer. After a reload the texts come
  back too, but attach the notes again.

## Undo and retry

`/undo` reverts the last vault change the agent made **in this chat**. It does
not reach another chat or tab, and a reload or session switch clears the history.
A failed load that leaves the current conversation open keeps its undo history.
If you edited the file after the agent's content change (a write, an edit, or a
property change), `/undo` refuses and says so: your edit stays, and that change
is skipped so the next `/undo` reaches the change before it. A change whose
result could not be checked is refused the same way. All changes of one
[script](../features/scripts.md#changes) are one `/undo`.

Every answer has copy and retry actions. Click a sent message to **rewind to
here**: edit it and send it again. Sending removes its reply and everything after
it. While you edit, that part is hidden and the status line says what will be
removed. Esc, or **Cancel** beside the status line, brings it back and nothing
changes. Files that the agent changed stay changed (use `/undo` for them). The
edited text is sent as a prompt, so a `/` command in it does not run. A just-sent
message can be clicked at once, and editing a turn brings back its attached notes
as chips. Enter resends. If a subagent reports back while you edit, the agent goes
on: you see its work and its approval cards, and you can send the edit when it is done.
