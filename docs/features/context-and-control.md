# Context and control

Tool paths are vault-relative: the plugin rejects `..` and absolute paths, and a direct access to an ignored path fails with a message that it is private.

## Context attachments

The active note is not attached. The agent gets a pointer with its path, the selected text, and the other open notes (paths only), and reads text with `read` (line ranges) or `vault_inspect` (search). An attachment can be a note, heading, block, folder, a dragged item, selected text, or an image (PNG, JPEG, GIF, WebP); an image needs a model that accepts images.

The ignore list always wins: ignored notes stay out of listings and search, are never named in the pointer, and cannot be read. Root `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` are also left out; they are implicit context when present.

## Approval gates

Read-only vault tools need no approval. Mutating tools use one policy, global or per tool: **allow** (run without asking), **ask** (show the arguments, with a diff or preview where available), or **deny** (block).

**Allow in this chat** on an approval card stops asking for that tool until the chat ends or you switch to Safe. It does not change settings. The button is not there for a folder delete with its contents, or for a subagent on another profile: those ask each time. For a lasting rule, set the tool in **Agent > Approval gates > Per-tool overrides**.

YOLO auto-approves most mutating tools until you switch back; a per-tool **Ask** or **Deny** and an MCP server **Deny** still apply. A recursive folder delete still asks unless that tool is set to Allow.

## Compaction

Long sessions compact before the context window overflows. `/compact [instructions]` summarizes older turns now; text after the command guides what the summary keeps. Token estimates count CJK characters closer to one token each. A summary chunk that is empty or cut off at the token limit is not committed; a failed or no-gain automatic compaction backs off and shows one notice.

The toolbar context ring shows the next-request load (transcript, prompt and skills, tool schemas, reserve); hover or tap for a breakdown. Deferred MCP tools show only as a count, and the numbers are estimates; the last line shows the provider count, when reported.

Compaction keeps artifact references, so the `artifact` tool can reopen exact source snapshots later (`action=read` or `action=search`). After compaction, reading a note again serves its content instead of a pointer to text that was folded away.
