# 0021 — Scripts plan their vault changes and ask once

- Status: Accepted as part of the opt-in `codemode` experiment
- Date: 2027-01-01
- Issue: #597
- Builds on: [0008](0008-approvals-are-inline-and-deny-by-default.md), [0017](0017-one-permission-posture.md)
- Replaces: section 1 ("Read-only") of [0019](0019-scripts-orchestrate-tools-with-one-approval.md)

## Decision

A script can call `write`, `edit`, `set_properties`, `rename`, `delete` (one
file), and `download_file`. While the program runs, such a call only checks the
change and adds it to a list. After the program ended well, the list goes
through one gate, and then the plugin makes the changes.

1. **Plan first.** A call passes the same checks as a direct call: private
   paths, Deny rows, and the tool's own check. A change that cannot work, or
   that `/undo` could not take back, is an error in the program. A program that
   fails or is stopped changes nothing.
2. **One card.** If one change of the list asks, one card shows all of them, by
   kind. Deletes, replaced notes, and downloads are always open. "Allow small
   script edits in this chat" covers up to 10 changes without a delete or a
   download. It is its own grant and never covers a direct call.
3. **No dependent changes.** One note gets one content change and one move.
   Reads show the vault before the changes. The changes are made by kind: texts,
   deletes, moves, downloads. So a link that Obsidian rewrites on a move never
   breaks a later edit.
4. **Nothing stale.** If a file of the list changed while the card was open,
   nothing is made. Each file is checked again just before its own change.
5. **A true report.** The first failure ends the work, except a failed download.
   Stop ends it between two changes. The model and the step row get the real
   numbers; the program's own result is left out when a change is missing.
6. **One undo.** All changes of one script are one undo entry.
7. **Subagents stay read-only.** A child cannot show a card.
8. **MCP calls that change something join the list.** This counts for a tool that
   its server marks (`readOnlyHint: false`, or any `destructiveHint`; `destructiveHint: true` also
   when it says read-only). They are
   sent last, and not at all when a change before them failed: nothing can take
   them back. In the program such a call gives `null`: reading a field of it
   stops the program, so "undefined" never gets into a note.

## Why

Bulk changes are the tasks where a script helps most: with direct calls, 30
notes are 30 cards. A card before the run could show only the source, and a user
cannot approve changes from source code. A list of real changes can be read, and
it is made before anything is changed.

Real changes during the run were the other option. The program could then read
its own changes, but a Stop or an error in the middle would leave half of the
work done before the user saw any of it.

## Consequences

- A program cannot read what it planned. The tool description says so.
- An MCP tool without any mark still acts at once, and the card before the run
  says so. Many servers give no mark, also for tools that only read. If those
  tools joined the list, a script could not use their answers.
- The list, the grant name, and the `details` of the step can change until
  graduation (ADR 0018).

## Links

- `src/codemode/change-list.ts`, `src/codemode/make-changes.ts`
- `src/agent/script-changes.ts` (checks, file state, the one undo)
- `src/ui/script-changes-card.ts`
- [Scripts](../features/scripts.md)
