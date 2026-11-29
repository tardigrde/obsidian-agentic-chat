# Context and control

Agentic Chat gives the model context through explicit attachments and vault tools. Vault tools accept only vault-relative paths. The plugin rejects `..` and absolute paths, and ignored paths report as not found.

## Context attachments

The active note is not attached. The agent gets a short pointer instead: the active note's path, any selected text, and the other open notes (paths only). It reads the text with `read` (line ranges) or `vault_inspect` (search). You can add note, heading, block, folder, drag-and-drop, and selected-text attachments.

The ignore list always wins. Ignored notes are invisible to the agent and are never named in the pointer.

Root standing-instruction files (`AGENTS.md`, `CLAUDE.md`, and `GEMINI.md`) are also left out of the pointer. They are implicit context whenever present.

## Approval gates

Read-only vault tools run without approval. Mutating tools can be configured globally or per tool as:

| Policy | Behavior |
| --- | --- |
| allow | Run without asking. |
| ask | Show arguments and a diff before running. |
| deny | Block the tool. |

YOLO auto-approves most mutating tools until you switch back. A per-tool **Ask** or **Deny** still applies in YOLO, and a recursive folder delete still asks (unless the delete tool is set to Allow).

## Compaction

Long sessions compact automatically before they overflow the configured context window. Run `/compact [instructions]` to summarize older turns immediately. Anything after the command is passed as guidance for what the summary should preserve.

The context ring in the toolbar reports the full next-request load: the transcript, the system prompt and loaded skills, the active tool schemas, and the response reserve. Hover the ring, or tap it (on a phone too), to see the breakdown: instructions and skills, built-in and MCP tools, tool results, and the reserve. Deferred MCP tools are not sent, so they show as a count. The numbers are estimates; the last line shows the provider's count for the last reply, when the provider reported one.

Compaction summaries preserve artifact references for large tool outputs, so you can reopen exact source snapshots with the `artifact` tool (`action=read` or `action=search`) after older turns are summarized away.
