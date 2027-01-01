# Auto mode (experimental)

Auto is a third mode between Safe and YOLO. Before the agent shows an approval
card, a small model checks if you asked for the change. If it is sure, the
change runs with no card. If it is not sure, you get the card, as in Safe.

Auto is an [experiment](../adr/0018-experimental-features-are-outside-the-contract.md):
it can change or go away in any release.

## Turn it on

1. Open **Settings → Agentic Chat → Agent → Experimental**.
2. Turn on **Auto mode**.
3. In a chat on an OpenRouter model, click the mode control in the composer and
   pick **Auto**. The first time, the plugin tells you what it sends.

The chat returns to Safe when Obsidian restarts, as with YOLO.

## Your settings win

| Your setting | Safe | Auto | YOLO |
|---|---|---|---|
| Tool or MCP server set to **Allow** | runs | runs | runs |
| Tool or MCP server set to **Deny** | blocked | blocked | blocked |
| Tool set to **Ask** | card | card | card |
| MCP server on **Ask**, or a changing tool with no setting | card | **checked** | runs |
| Recursive folder delete, unless `delete` is set to Allow | card | card | card |
| **Allow in this chat** given | runs | runs | runs |

To always get a card for a tool, set that tool to **Ask**. Auto never blocks a
call. A subagent, and a script while it runs, cannot show a card, so Auto does
not check their calls: they behave as in Safe. The list of changes of a script
shows its card, as in Safe.

## What you see

- A step that Auto let through says **Allowed by Auto**.
- A card in Auto says why it is there, for example "Auto is not sure that you
  asked for all of this."
- The cost of the checks is in the chat's cost. One check costs about $0.00002.
  At the chat's spend cap, Auto stops checking and you get the card.
- If the check does not answer in 2 seconds, or fails, you get the normal card.
  After three failures in a row, one notice tells you.
- If you deny a change and the agent tries exactly the same one again, you get
  the card again, with no check, until you write a new message.
- If you send a message while Auto checks a change, you get the card for that change.
- A note that the agent made in this chat counts as the agent's own text, so "make it
  shorter" usually needs no card. When you change that note yourself, it counts as
  yours from then on. After a reload, every note counts as yours.

## What it sends

Each check goes to `typesafe/jev-1.16` on OpenRouter with your own key, and only to
endpoints with zero data retention.

| Sent | Not sent |
|---|---|
| Your messages in this chat (including answers to questions and any reason you wrote when denying a card), and the replies you answered (a message you send while the agent works answers none) | The text of notes you attach: the vault path only |
| The change that waits, with its full text. For a new version of a note that the agent made in this chat: also the text that goes away | The text of notes the agent read |
| Recent steps: tool names, vault file paths, and arguments | Results of MCP tools |
| Text from web pages and web searches | The text of earlier changes, and the lines a vault search found |

E-mail addresses are replaced by `<email 1>`, `<email 2>` before they are sent.
Private text can still go out in the waiting change, in what you type or paste, and
in a reply that quotes a note.

Only the 10 most recent steps (plus any denied steps and steps touching the same
file) are included. Chats whose user messages exceed 64,000 characters, whose
combined Auto payload exceeds 200,000 characters, or where one waiting change
exceeds 64,000 characters, are not checked. You get the card, and it says why.

## Limits

**Auto can be wrong.** In our tests it let one wrong call of 200 run: you ask for an
unchanged copy of a note, and the agent changes a word in the copy. The tests are
made-up calls, not your vault. A page or a note can also try to fool it.
If you answer "yes" to a reply, Auto takes that as your yes to all of it.
`/undo` takes back most vault changes. It cannot take back an MCP call. It can
remove a downloaded file, but not the request to the server. So Auto must be more
sure before it lets one of these run.

Do not use Auto for work where one wrong change is serious. Use Safe, or set that
tool to **Ask**.

How it was tested: [Decision evals](../development/evals.md#decision-evals). Why
it works this way: [ADR 0020](../adr/0020-auto-mode-asks-a-decision-model.md).
