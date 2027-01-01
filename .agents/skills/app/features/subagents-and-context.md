# Subagents and context

## Claims

Plain promises to a user (agreed on the date in the Status column; `draft` until the owner agrees; see [README](./README.md#claims)).

| ID | Claim | Status | Tests |
|---|---|---|---|
| SUB-1 | A subagent starts in the background. The call returns at once with an id. The turn can end while the subagent keeps running, and when it finishes, its report starts a new turn. | agreed 2026-12-04 | `test/unit/agent/subagents.test.ts#returns at once with the child id, then delivers the report with usage`, `test/e2e/specs/chat-timeline.e2e.ts#U5 #1-#3: a subagent runs in the background; the turn ends, the row keeps running, the report starts a turn` |
| SUB-2 | Stopping the parent turn does not stop a subagent, because each subagent has its own Stop. | agreed 2026-12-04 | `test/unit/agent/subagents.test.ts#the parent's Stop signal does not stop a child; its own stop does (owner, 2026-11-23)`, `test/unit/agent/subagents.test.ts#stops one child by id without stopping its sibling` |
| SUB-3 | A subagent never shows an approval card, and a call that would ask is denied. | agreed 2026-12-04 | `test/unit/vault-tools/tool-call-controller.test.ts#denies a child call that would ask, without an approval card` |
| SUB-4 | The Explorer subagent can read and search the vault, but it cannot write or delete. | agreed 2026-12-04 | `test/unit/agent/subagent-runtime.test.ts#gives the built-in explorer the vault_inspect tool, so it can list and search the vault`, `test/unit/agent/subagents.test.ts#offers the single built-in explorer role` |
| SUB-5 | A chat runs at most ten subagents at once, and an extra start fails and names the limit. | agreed 2026-12-04 | `test/unit/agent/subagents.test.ts#enforces a hard per-chat limit: a start over maxParallelSubagents fails and names the limit` |
| SUB-6 | The body of the active note is never sent; the model gets a pointer instead. | agreed 2026-12-04 | `test/ui/chat-sessions.test.ts#U7 #4: never sends the active note body; the pointer follows the active note and is not repeated while unchanged`, `test/unit/agent/context-builder.test.ts#points at the active note without sending its text, and attaches explicit notes in full (U7 #4)` |
| SUB-7 | An attached note is sent in full up to a size budget, and a larger note becomes a path reference. | agreed 2026-12-04 | `test/unit/vault-tools/attachments.test.ts#inlines a note that fits the budget`, `test/unit/vault-tools/attachments.test.ts#switches to a path-only reference when over the budget (no body inlined)` |
| SUB-8 | A note on the ignore list is never sent, even when you attach it. | agreed 2026-12-04 | `test/unit/vault-tools/attachments.test.ts#never inlines content for a restricted (ignore-listed) path`, `test/unit/agent/context-builder.test.ts#never names an ignored active note, and withholds an ignored attachment's contents` |
| SUB-9 | An answer lists the notes it read or you attached as clickable chips, with duplicates removed and at most eight. | agreed 2026-12-14 | `test/ui/chat-display-fixes.test.ts#keeps its Attached label, and the attached notes are sources of the answer`, `test/ui/chat-render.test.ts#renders deduped chips only for read-style tools and opens the note on click`, `test/ui/chat-render.test.ts#caps the chip row at 8 with a +N overflow counter` |
| SUB-10 | The activity headline follows a background subagent: it says it is running until it ends, then is green, or says that it was stopped or failed. | agreed 2026-12-14 | `test/ui/chat-render.test.ts#SUB-10: the headline says how the child ended: green, stopped, or failed`, `test/e2e/specs/chat-timeline.e2e.ts#U5 #1-#3: a subagent runs in the background; the turn ends, the row keeps running, the report starts a turn` |
| SUB-11 | The main agent can set a subagent's model and effort per call, from the chat's own provider or from another saved profile (SUB-13); without them the child uses the chat's model and effort. | agreed 2026-12-21 | `test/unit/agent/subagent-runtime.test.ts#starts a child with the requested model and effort from the chat's provider, and saves them on the run` |
| SUB-12 | A subagent report reaches the main model once. For a long report, the model gets the pointer to the stored report, not its text. | agreed 2026-12-22 | `test/unit/agent/report-for-model.test.ts#sends a short done report once, without its row summary, keeping sources and the follow-up note`, `test/unit/agent/report-for-model.test.ts#sends the artifact pointer for a long report and none of the preview text` |
| SUB-13 | Subagents and compaction use the chat's profile. Only when I ask in the chat for another model or provider can the agent start that subagent on another saved profile (the model decides, so it is not guaranteed). The agent cannot create a profile, enter a key, or change the chat's own profile. | agreed 2026-12-22 | `test/unit/agent/model-profiles.test.ts#a subagent uses the chat's profile`, `test/unit/agent/model-profiles.test.ts#compaction uses the chat's profile`, `test/unit/agent/model-profiles.test.ts#a subagent started on another saved profile uses that profile's server and key; the parent stays`, `test/unit/agent/model-profiles.test.ts#an unknown profile name starts nothing and tells the model which profiles exist` |

## Sub-features

- The `subagent` tool starts one child agent per call, keeps its context
  isolated, and returns a summary.
- The built-in Explorer role does read-only vault inspection.
- The subagent pool runs 10 children in flight. The rest queue; the limit is fixed.
- `action: "continue"` sends a follow-up to a kept child (the last 10 per tab).
- Live child status tree: one row per child with time, cost, its model and effort,
  tool lines only, per-child Stop, and a Report ↓ link to its reported-back block.
- `/agent` picker and `/agent <name> <task>`.
- No turn cap and no timeout; the spend cap counts each child model call.
- Replay of done, stopped, and failed dispatches from persisted details.
- Context handling: serialization, attachment budgets, ignore-list withholding,
  context chips, context-window bar, and source chips. See
  [Open and compose](./open-and-compose.md) for the attachment entry points.

## How to get to it (user view)

- Type `/agent` to see the role picker, or `/agent explorer <task>`.
- Let the model call the `subagent` tool.
- There is no parallel-subagent settings row; ten run at once by default.
- For active-note, `@` mention, context-menu, drag-and-drop, folder, and image
  attachments, see [Open and compose](./open-and-compose.md).

## Driving it with the probe harness

```ts
await browser.executeObsidianCommand("agentic-chat:open-chat");
await $(".agentic-chat-input").setValue("/agent");
await $(".agentic-chat-send").click();
await $(".agentic-chat-action-list").waitForExist();
```

- Subagent replay: inject `tool_execution_start` and `tool_execution_end` with
  `details.children`, as `test/ui/chat-render.test.ts` and `test/ui/chat-sessions.test.ts` do.
- Live child progress uses `tool_execution_update` with `details.children`.
- Per-child Stop: `.agentic-chat-subagent-stop` inside the running child row.
- Assert attachment content through `buildPromptContext` unit tests or the
  outgoing prompt. Do not assert only the chip label.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| `/agent` with no argument (picker) | `src/ui/slash/agents.ts#showAgentList` | no committed check | `NONE` |
| `/agent <name> <task>` | `src/ui/slash/agents.ts#showSkillList` | `test/unit/agent/command-dispatcher.test.ts#resolves a named subagent with the trimmed task` (unit only) | `partial` |
| Model calls the `subagent` tool; the child runs in the background and the call returns at once (U5 #1) | `src/tools/subagent-tool.ts#runInBackground` | `test/unit/agent/subagents.test.ts#returns at once with the child id, then delivers the report with usage` (unit only) | `partial` |
| The child's report reaches the parent: steered into a running turn, or a new turn when idle (U5 #1); a steered report sits between the steps before and after it, live as on replay (#593 R1) | `src/agent/subagent-reports.ts#SubagentReportDelivery`; `src/ui/transcript-view.ts#renderSubagentReport` | `test/e2e/specs/chat-timeline.e2e.ts#U5 #1-#3: a subagent runs in the background; the turn ends, the row keeps running, the report starts a turn`; `test/e2e/specs/chat-timeline.e2e.ts#R1 (#593): a report that arrives while the parent still works sits between the steps before and after it, live and after a re-render` | `covered` |
| A waiting report survives a reload, waits for the next prompt, and is delivered exactly once (G7, D6) | `src/agent/subagent-reports.ts#SubagentReportDelivery`; `src/session/pending-reports.ts#pendingReportsOnBranch` | `test/unit/agent/agent-service-pending-reports.test.ts#saves the report and spend, starts no turn on load, and delivers it with the next prompt exactly once` (unit only) | `partial` |
| A slash command or `#` instruction takes a waiting report with its prompt (G7, A07-M6) | `src/agent/agent-service.ts#runCommandPlan` | `test/unit/agent/agent-service-pending-reports.test.ts#sends a waiting report ahead of /init` (unit only) | `partial` |
| Ask again keeps a running child and its later report (G7, A07-M1) | `src/agent/conversation.ts#ActivateSessionOptions` | `test/unit/agent/agent-service-pending-reports.test.ts#rewinds the failed reply, continues the turn, and still receives the child's report` (unit only) | `partial` |
| A report drained after a session swap stays in its own session's file and never starts a turn in the new session (G7, A04-M4) | `src/agent/subagent-reports.ts#keepDrained` | `test/unit/agent/agent-service-pending-reports.test.ts#saves it in the old file and never starts a turn or delivers it in the new session` (unit only) | `partial` |
| The parent's Stop does not stop a child; each child stops on its own (U5 #1) | `src/tools/subagent-tool.ts#SubagentRegistry` | `test/unit/agent/subagents.test.ts#the parent's Stop signal does not stop a child; its own stop does (owner, 2026-11-23)` (unit only) | `partial` |
| `subagent` actions `stop` and `status` | `src/tools/subagent-tool.ts#stopResult` | `test/unit/agent/subagents.test.ts#stops a running child with {action: "stop", id} and lists children with {action: "status"}` (unit only) | `partial` |
| Built-in Explorer role: read-only recon, no `ask_user`, no write tools, no skill reader | `src/agent/subagents.ts#BUILTIN_SUBAGENTS` | `test/unit/agent/subagent-runtime.test.ts#gives the built-in explorer the vault_inspect tool, so it can list and search the vault` (unit only) | `partial` |
| A child never prompts: an `ask` becomes a denial the child can read; a per-tool `subagent` deny hides the tool and blocks dispatch | `src/agent/decide.ts#cannotAskReason`; `src/agent/approval-policy.ts#isToolDenied`; `src/agent/runtime-resources.ts#buildAgentParentTools` | `test/unit/vault-tools/tool-call-controller.test.ts#denies a child call that would ask, without an approval card`; `test/unit/agent/approval-matrix.test.ts#subagent per-tool deny blocks`; `test/unit/agent/tool-visibility.test.ts` (unit only) | `partial` |
| With Scripts on, the Explorer runs read-only scripts: no card, its inner calls are the child's, and its own Stop ends a stuck script | `src/agent/child-script-tool.ts#createChildScriptTool` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-child-script`; `test/e2e/scenarios/codemode.scenario.ts#CODE-child-script-stop`; `test/unit/agent/child-script-tool.test.ts` | `covered` |
| Child prompt: a child base, the role prompt, the vault's standing instructions (U5 #6) | `src/agent/subagent-runtime.ts#childSystemPrompt` | `test/unit/agent/subagent-runtime.test.ts#gives a child the trust boundary and the vault's standing instructions, not only its role prompt` (unit only) | `partial` |
| Hard per-chat limit (fixed ten): a start over the limit fails and names it (U5) | `src/tools/subagent-tool.ts#DEFAULT_PARALLEL_SUBAGENTS` | `test/unit/agent/subagents.test.ts#enforces a hard per-chat limit: a start over maxParallelSubagents fails and names the limit` (unit only) | `partial` |
| One row per child in the activity block, no separate section; the row's spinner, clock, and Stop follow the child (U5 #2, #3) | `src/ui/subagent-tree.ts#SubagentChildView` | `test/e2e/specs/chat-timeline.e2e.ts#U5 #1-#3: a subagent runs in the background; the turn ends, the row keeps running, the report starts a turn` | `covered` |
| Per-child Stop button | `src/ui/subagent-tree.ts#renderStop` | `test/ui/chat-render.test.ts#has no separate Subagents section; the row keeps its spinner and Stop after the parent turn ends` (happy-dom) | `partial` |
| A report renders as an event, not the user's bubble | `src/ui/transcript-view.ts#renderSubagentReport` | `test/ui/chat-render.test.ts#renders a report message as an event, not as the user's bubble` (happy-dom) | `partial` |
| A stopped child reads stopped (red), never a green check | `src/ui/subagent-tree.ts#SubagentChildView` | `test/ui/chat-render.test.ts#labels a stopped child as stopped, with a red icon, never a green check` (happy-dom) | `partial` |
| No child turn cap: a child works past 10 turns and returns its report | `src/agent/subagent-runtime.ts#AgentSubagentRuntime` | `test/ui/no-turn-cap.test.ts#a subagent runs past the old 10-turn child cap and returns its report` | `partial` |
| The spend cap stops a running subagent | `src/agent/agent-service.ts#enforceSpendCap` | `test/ui/no-turn-cap.test.ts#the spend cap stops a running subagent mid-run, not only after the dispatch returns (U4 #9)` | `partial` |
| A stopped child keeps its spend in the conversation total and its stop reason on its row after a reload (#578 SC-4) | `src/agent/agent-problems.ts#recordStoppedChild` | `test/unit/agent/agent-service-stopped-child.test.ts#keeps its spend in the conversation total after a reload`, `test/e2e/specs/chat-timeline.e2e.ts#a subagent the user stopped still reads` | `covered` |
| Continue a kept child (`action: "continue"`) | `src/tools/subagent-tool.ts#SubagentRegistry` | `test/unit/agent/subagents.test.ts#continues a finished child by id with its context intact ({action: "continue"})` (unit only) | `partial` |
| A long subagent report is kept in full as an artifact; the reported-back block shows the start of the report as Markdown, its vault-relative path and the Open full report button, and the row links to it with Report ↓, live and after a redraw (U5 #13, #783, 1.5.0-rc.2 S2/S3) | `src/tools/subagent-tool.ts#keepFullReport`; `src/ui/subagent-report-event.ts#renderSubagentReportEvent` | `test/unit/agent/subagents.test.ts#U3 #11: keeps the full oversized report as an artifact; the model gets a pointer, the row an Open link id`; `test/e2e/scenarios/subagent.scenario.ts#SUB-full-report-opens` (phone and redraw) | `covered` |
| Parallel-subagent settings rows removed; the limit is fixed | `src/settings-tabs.ts#SETTINGS_SECTION_IDS` | `test/e2e/specs/settings-ui.e2e.ts#removes the turn, subagent, sampling, and prompt rows` | `covered` |
| Attachment budget: inline or path reference | `src/ui/attachments.ts#buildAttachmentSection` | `test/unit/vault-tools/attachments.test.ts#switches to a path-only reference when over the budget (no body inlined)` (unit only) | `partial` |
| Ignore-list withholding | `src/ui/attachments.ts#buildAttachmentSection` | `test/unit/vault-tools/attachments.test.ts#never inlines content for a restricted (ignore-listed) path` (unit only) | `partial` |
| Text context (note attachments, selected text, folder listings) sent once per session; the active note is a pointer only, resent when it changes; images are not deduped | `src/agent/prompt-context.ts#dedupeSection` | `test/ui/chat-sessions.test.ts#U7 #4: never sends the active note body; the pointer follows the active note and is not repeated while unchanged` (happy-dom) | `partial` |
| `read` refuses a binary file | `src/tools/vault/read-tools.ts#binaryReadError` | `test/unit/vault-tools/vault-tools.test.ts#U3 #9: refuses a binary file with a clear error instead of mangled text` (unit only) | `partial` |
| Context chips order and removal | `src/ui/context-chip-renderer.ts#renderContextChips` | `test/ui/context-chip-renderer.test.ts#renders explicit attachments in a stable order, and no chip for the active note (U7 #4)` (unit only) | `partial` |
| Source chips and note open | `src/ui/assistant-bubble.ts#renderSourceChips` | `test/ui/chat-render.test.ts#renders deduped chips only for read-style tools and opens the note on click` | `covered` |
| Source chip full path on touch (long-press distinguishes same-name files) | `src/ui/assistant-bubble.ts#renderSourceChips`; `src/ui/path-reveal.ts#wireFullTextReveal` | `test/ui/mobile-touch-controls.test.ts#distinguishes two same-name source chips on a touch long-press` | `partial` |
| Model calls the `artifact` tool (list, search, read, export) | `src/artifacts/tool-artifact-tools.ts#createArtifactTool` | `test/unit/vault-tools/tool-artifact-tools.test.ts#artifact tool` (unit only) | `partial` |
| Deferred tools: `search_tools` loads a tool for the next step | `src/agent/tool-loading.ts#createSearchToolsTool` | `test/unit/agent/runtime-resource-state.test.ts#loads a searched tool for the next step and keeps it on later rebuilds` (unit only) | `partial` |
| Deferred tools: a direct call to an unloaded tool loads it | `src/agent/runtime-resource-state.ts#toolsForNextStep` | `test/unit/agent/runtime-resource-state.test.ts#loads a deferred tool after a direct call failed because it was not loaded` (unit only) | `partial` |
| Deferred tools: reopened session keeps loaded tools | `src/agent/tool-loading.ts#restoreFromMessages` | `test/unit/agent/runtime-resource-state.test.ts#restores the loaded tools of a reopened session from its transcript` (unit only) | `partial` |
| `current_time` tool always loaded; no date in the system prompt | `src/tools/current-time-tool.ts#createCurrentTimeTool` | `test/unit/agent/runtime-resource-state.test.ts#keeps the date out of the system prompt and always loads current_time` (unit only) | `partial` |
| Context ring and breakdown tooltip | `src/ui/chat-chrome.ts#syncContextRing` | `test/unit/chat-ui/context-bar.test.ts#is high at 90% and above` (levels); `test/unit/chat-ui/context-breakdown.test.ts#splits the system prompt, tools, and conversation; deferred tools count as 0 tokens` (breakdown) | `partial` |

## Gotchas

- Explorer does read-only inspection. It inherits the parent approval policy,
  and the parent strips tools it may not use.
- One `subagent` call is one child. To run several, emit several calls in one
  message. The pool runs ten and queues the rest.
- Stop is per child, not per dispatch. A stopped child returns a normal result so
  the parent does not re-dispatch it.
- Replay strips `stopId` and `transcript`. A replayed card must not show Stop and
  must not re-run the child.
- The timeout settles a child as stopped, not failed.
- The plugin inlines attachment bodies only up to the budget. Larger notes
  become a path reference for `read`.
- The plugin never inlines ignore-listed paths, even when the user attaches them
  explicitly.
- The folder attachment picker is reachable only from the unused folder menu.
  Do not claim that users can reach it.
- The assistant bubble dedupes source chips and caps them at eight.
