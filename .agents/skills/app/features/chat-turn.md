# Chat turn

## Claims

Plain promises to a user (agreed on the date in the Status column; `draft` until the owner agrees; see [README](./README.md#claims)).

| ID | Claim | Status | Tests |
|---|---|---|---|
| TURN-1 | While a turn runs, Enter sends your text as steering for the active turn. | agreed 2026-12-04 | `test/e2e/specs/composer-paths.e2e.ts#steers after a successful tool call while the agent is running` |
| TURN-2 | During a turn, an empty draft shows Stop, and typing turns the same button into Queue. | agreed 2026-12-04 | `test/e2e/specs/chat-timeline.e2e.ts#Stop/Queue: one round button (Stop on an empty draft, Queue with text); Escape stops`, `test/e2e/specs/composer-queue.e2e.ts#Stop on an empty draft, Queue once the user types; the queued bubble is sent after the turn` |
| TURN-3 | If you press Stop and then send a new message, the new turn replaces the stopped one, and the stopped answer is not shown. | agreed 2026-12-04 | `test/e2e/specs/composer-paths.e2e.ts#stops, then sends the draft as a replacement turn` |
| TURN-4 | A message queued during a turn shows in the chat as a dashed bubble. Queued messages are sent in order, one turn each, when the turn ends. | agreed 2026-12-30 | `test/e2e/specs/composer-queue.e2e.ts#sends three queued messages in order, one turn each`, `test/e2e/specs/composer-queue.e2e.ts#Stop on an empty draft, Queue once the user types; the queued bubble is sent after the turn` |
| TURN-5 | A slash command typed during a turn waits: the menu still shows, the command runs when the turn ends, and it is never sent to the model. | agreed 2026-12-14 | `test/e2e/specs/composer-queue.e2e.ts#shows the slash menu while a turn runs, and Enter queues the command with no error`, `test/e2e/specs/composer-queue.e2e.ts#runs a queued slash command as a command and never sends it to the model` |
| TURN-6 | An `ask_user` question shows its choices; choosing one answers the question and removes the card. | agreed 2026-12-04 | `test/ui/chat-ask-user.test.ts#shows the question and choices, and a choice answers and removes the card` |
| TURN-8 | Vault images show inline in a reply, and an attached image shows as a thumbnail that opens the image. | agreed 2026-12-04 | `test/ui/chat-render.test.ts#renders vault image embeds in assistant markdown and leaves code untouched`, `test/ui/chat-render.test.ts#shows one openable thumbnail per attached image and does not echo the sent user turn` |
| TURN-9 | An attached note chip clears from the composer when the message is sent. | agreed 2026-12-04 | `test/e2e/specs/composer-queue.e2e.ts#clears an attached chip when the message is sent` |
| TURN-10 | The pencil puts a queued message back in the composer, and the X deletes it. After Stop, an error or the spend cap, no queued message is sent and the texts go back to the composer. | agreed 2026-12-30 | `test/e2e/specs/composer-queue.e2e.ts#the pencil puts a queued message back in the composer, and the X deletes it`, `test/e2e/specs/composer-queue.e2e.ts#after Stop, no queued message is sent and the texts go back to the composer`, `test/ui/composer-queue.test.ts#a failed turn gives every queued text back, and says so`, `test/ui/composer-queue.test.ts#the spend cap gives every queued text back` |
| TURN-11 | A run ends when you press Stop, when the loop guard trips, or when the spend cap is reached. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#renders a scripted turn, answers /plan locally, runs /skill, and Stop clears a running turn`, `test/unit/agent/agent-service-approval.test.ts#loop guard soft-stops after 4 identical scripted tool batches and appends a plain-text message`, `test/unit/agent/agent-service-spend.test.ts#aborts an in-flight turn once the running turn crosses the spend cap` |
| TURN-12 | A gateway that rejects `stream_options` still has its tokens counted, so the spend cap sees the turn. | agreed 2026-12-08 | `test/acceptance/provider-contract.test.ts#L2: a gateway that rejects stream_options still reports the tokens, so the spend cap sees the turn` |
| TURN-13 | An OpenAI-compatible stream with no `finish_reason` ends as a normal answer, not an error. | agreed 2026-12-08 | `test/acceptance/provider-contract.test.ts#L4: a gateway that streams anyway, without finish_reason, gives a normal answer` |
| TURN-14 | While you wait for the model, the chat shows how long you have waited. When a request fails and is retried, it says so, with the attempt number and a short reason. | agreed 2026-12-14 | `test/e2e/specs/waiting-and-tabs.e2e.ts#says a failed request is being retried, and shows the time waited`, `test/unit/agent/stream-runtime.test.ts#says it is retrying, with the attempt and the reason, and clears that when the answer starts` |
| TURN-15 | If a change did not run because you stopped, denied, or reloaded, the activity headline is not plain green, and it says how many did not run. | agreed 2026-12-14 | `test/e2e/specs/waiting-and-tabs.e2e.ts#does not show a finished turn as plain green when a write did not run`, `test/ui/denied-and-stopped-calls.test.ts#does not show a plain green headline when a write was stopped, and no Error label` |
| TURN-16 | A script step shows its summary and tools; open, it shows the source and each call it made. While a script runs, the chat stays usable, and Stop ends it. | agreed 2026-12-21 | `test/ui/step-script.test.ts#shows the summary, the tools, the folded source, and each call`, `test/e2e/specs/codemode-worker.e2e.ts#ends a catastrophic regular expression by terminate while a main-thread timer ticks (P0-2)` |
| TURN-17 | When you click a sent message, the chat hides what sending would remove and says so. Cancel brings it back. Changed files stay changed. | draft | `test/e2e/specs/composer-paths.e2e.ts#rewind to here hides what sending would remove, and Cancel brings it back (#784)`, `test/ui/rewind-hint.test.ts#says before the send how many later messages go, and Cancel keeps them`, `test/ui/rewind-hint.test.ts#keeps saying what the send removes when a settings save or a mode change redraws the bar`, `test/e2e/specs/chat-timeline.e2e.ts#shows the approval card of a turn that a report starts while a sent message is edited (#784)` |
| TURN-18 | While a message is queued, the attach button still opens the note list. | draft | `test/e2e/specs/composer-queue.e2e.ts#the attach button opens the note list while a message is queued` |
| TURN-19 | The session file keeps why a turn did not finish (the provider's error, a spend cap, Stop, a closed chat) and each cost alert. It keeps them also after Retry. | draft | `test/ui/turn-end-log.test.ts#keeps the provider's error after Retry removed the failed reply, with secrets cut`, `test/ui/turn-end-log.test.ts#names a spend cap stop with its text`, `test/ui/turn-end-log.test.ts#saves one cost alert, with the cost and the limit` |
| TURN-20 | When the provider is busy, the chat tries three more times, after about 2, 5 and 10 seconds, or after the time the provider names. Stop ends the wait. | draft | `test/unit/agent/stream-runtime.test.ts#waits about 2, 5 and 10 s while the provider is busy`, `test/unit/agent/stream-runtime.test.ts#ends a long wait when the user presses Stop` |

## Sub-features

- Submit a prompt and stream assistant text into the transcript.
- A reasoning section, markdown rendering, and a settled status pill.
- Inline tool-call step cards, edit diffs, and result rows.
- Stop the active turn.
- One composer delivery path: Enter sends or steers, Shift+Enter adds a newline,
  Queue holds messages, and Stop then send replaces the turn.
- Inline `ask_user` question with choices and a free-text answer.
- Per-turn actions: Copy response, Ask again.
- Vault images (`![[pic.png]]`, vault-relative `![](path)`) render inline in
  replies; attached images show as thumbnails in the user bubble.
- An error banner with Retry.
- A vault path link on a tool step.
- Click a sent user turn to edit and resend it.
- A context-window bar, a usage readout, and a background-tab completion notice.
- A `run_script` step: the summary as its label, the declared tools, the
  folded source, the call list with failures, and how many of its planned vault
  changes were made (experiment `codemode`).

## How to get to it (user view)

- Type a prompt in the composer and press Enter, or click **Send**, while the
  agent is idle.
- While the agent responds, Enter steers the active turn and the send button
  changes to **Queue**. **Queue** holds the message as a dashed bubble until
  the turn ends; its pencil edits it and its X deletes it. **Stop** shows while
  the composer is empty; stop, then send, replaces the turn.
- Assistant turns show their actions under the text.
- `ask_user` renders a question card in the transcript.
- Click a sent user message to load it back into the composer. Enter resends;
  Escape or **Cancel** cancels. Long-press a path in a tool step on a phone to
  show its full text.

## Driving it with the probe harness

```ts
await browser.executeObsidianCommand("agentic-chat:open-chat");
await $(".agentic-chat-input").setValue("hello");
await $(".agentic-chat-send").click();

await browser.waitUntil(async () =>
  (await $(".agentic-chat-assistant .agentic-chat-text").getText()).length > 0,
);
```

- Deterministic: install scripted turns with `installScriptedTurns()` as
  `test/e2e/specs/approval-deterministic.e2e.ts` does.
- Live: configure `openai-compatible` with the three `AGENTIC_CHAT_*`
  environment variables, as `test/e2e/live/openwebui-live.e2e.ts` does.
- Approval: wait for `.agentic-chat-approval`, then `button=Allow` or
  `button=Deny`.
- Side effect: `browser.executeObsidian(({ app, obsidian }, path) => ...)`.
- Activity line: `[data-ac="activity"]` (`data-ac-state` running, needs-you,
  done, partial, error), `activity-head` (`aria-expanded`), `activity-body`, and one
  `[data-ac="step"]` row per tool call (`data-ac-state` running, done, error).
  The body is collapsed by default, so its text is not in `innerText`.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| Send a prompt and render a reply | `src/ui/chat-turn.ts#submit` | `test/e2e/specs/composer-paths.e2e.ts#sends with Enter while the agent is idle` | `covered` |
| Stream text deltas | `src/ui/transcript-view.ts#renderTranscript` | `test/ui/chat-render.test.ts#folds reasoning in as the first body entry, settled with its time` (synthetic stream) | `partial` |
| Reasoning folds into the activity line, one row per model call in event order | `src/ui/activity-line.ts#ReasoningEntry` | `test/e2e/specs/chat-transcript.e2e.ts#U3 #5 #3 #4: one spinner per turn; thoughts in event order; a folder is never a note link`; `test/ui/chat-render.test.ts#folds reasoning in as the first body entry, settled with its time` | `covered` |
| A thought row folds to one head (`Thought 2s`), nothing clipped or overlapping; a click opens the trace | `src/ui/activity-line.ts#ReasoningEntry` | `test/e2e/specs/chat-timeline.e2e.ts#U4 #2 #3: a thought row is one head (Thought + time), nothing clipped, nothing overlapping` | `covered` |
| One activity line per run of steps: text, tool, text keeps its order, live and on replay | `src/ui/transcript-view.ts#openSegment` | `test/e2e/specs/chat-timeline.e2e.ts#U4 #1: text, tool, text reads in that order, live and after a re-render`; `test/ui/transcript-order.test.ts#text, tool, text reads in that order, live and after a re-render` | `covered` |
| One activity line per segment, `· N failed`, rows on expand | `src/ui/activity-line.ts#ActivityLine` | `test/e2e/specs/activity-line.e2e.ts#shows one collapsed line per turn and four rows when expanded` | `covered` |
| One spinner while a turn runs (the activity line; no "Working…" line, U7 #2) | `src/ui/chat-chrome.ts#setRunning` | `test/e2e/specs/chat-transcript.e2e.ts#U3 #5 #3 #4: one spinner per turn; thoughts in event order; a folder is never a note link` | `covered` |
| Activity summary grammar | `src/ui/activity-summary.ts#summarizeSteps` | `test/unit/chat-ui/activity-summary.test.ts#groups verbs in the order they first happen and merges counts` (unit) | `partial` |
| A sent message shows at once, while the turn still prepares; a refused send takes it back | `src/ui/chat-turn.ts#dispatchPrompt` | `test/e2e/specs/composer-queue.e2e.ts#shows a sent message while the turn still prepares`; `test/e2e/scenarios/turn-recovery.scenario.ts` (a blocked send leaves no bubble) | `covered` |
| A slash message that is edited and sent again shows its short command, before and after a redraw | `src/ui/transcript-view.ts#renderOutgoingUserMessage` | `test/e2e/specs/redraw-consistency.e2e.ts#shows a slash message that was edited and sent again as the short command, before and after` | `covered` |
| Markdown rendering | `src/ui/assistant-markdown.ts#renderAssistantMarkdown` | `test/ui/assistant-bubble-rendering.test.ts#converts Obsidian callout blockquotes when MarkdownRenderer leaves them plain` (unit only) | `partial` |
| Tool step rows and diffs | `src/ui/activity-line.ts#startStep` | `test/e2e/specs/approval-deterministic.e2e.ts#asks before a scripted edit and undo restores the prior text` | `covered` |
| Tool-step vault path link; a folder is plain text with a folder icon and never creates a note | `src/ui/vault-open.ts#openVaultPath`; `src/ui/activity-line.ts#startStep` | `test/e2e/specs/chat-transcript.e2e.ts#U3 #5 #3 #4: one spinner per turn; thoughts in event order; a folder is never a note link` | `covered` |
| Full step path on touch: tap or long-press shows it; a broken Mermaid block shows its error text | `src/ui/activity-line.ts#startStep`; `src/ui/path-reveal.ts#wireFullTextReveal`; `src/ui/assistant-markdown.ts#renderMermaidBlocks` | `test/e2e/specs/mobile-viewport.e2e.ts#keeps the approval card visible and touchable at phone width`; `test/ui/mobile-touch-controls.test.ts#shows the full path on a tap or long-press of an activity step path`; `test/ui/path-reveal.test.ts#shows the full text after a touch long-press and swallows the click` | `covered` |
| Thought, Stop, and diff-expand controls reach the 44px touch target | `src/ui/reasoning-entry.ts#ReasoningEntry`; `src/ui/subagent-tree.ts#SubagentChildView` | `test/ui/mobile-css-targets.test.ts#grows Thought, subagent Stop, and diff-expand to the 44px hit token on touch` | `partial` |
| Stop the active turn (Escape in the composer; Stop on an empty draft) | `src/ui/chat-view.ts#stopActiveTurn`; `src/ui/chat-layout.ts#buildLayout` | `test/e2e/specs/composer-paths.e2e.ts#stops, then sends the draft as a replacement turn`; `test/e2e/specs/chat-timeline.e2e.ts#Stop/Queue: one round button (Stop on an empty draft, Queue with text); Escape stops` | `covered` |
| Stop one tab without aborting the other | `src/ui/chat-view.ts#buildLayout` | `test/e2e/specs/two-tab-stop.e2e.ts#stopping one tab does not abort the other tab's turn` | `covered` |
| Stop clears queued steering | `src/agent/steering-queue.ts#stop(agent: Agent)` | `test/unit/agent/agent-service-spend.test.ts#clears queued steering when the spend cap stops a run` (unit only) | `partial` |
| `/compact` skips when the session changed | `src/agent/conversation-compaction.ts#runManual` | `test/unit/agent/agent-service-compaction.test.ts#reloads the persisted transcript when compaction cannot replace the live agent` | `partial` |
| `/compact` summarizes all but the latest turn for the model, keeps every message in the chat, and shows one Compact card (result and folded Markdown summary) and the cut line where the compaction ran | `src/ui/slash/session.ts#runCompact`; `src/agent/compaction-runtime.ts#performCompaction` | `test/ui/slash-compact.test.ts#keeps the command bubble after the transcript redraw`; `test/unit/agent/compaction-runtime.test.ts#manual compaction keeps the latest turn instead of filling the automatic keep budget`; `test/unit/agent/compaction.test.ts#reports conversation tokens before and after, the context load, and the fixed overhead`; `test/e2e/specs/smoke.e2e.ts#shows the compaction summary inside the Compact card below the kept turn`; `test/ui/compaction-view.test.ts#keeps the full history, card, cut line, and Markdown summary after /compact and after reload` | `covered` |
| Compaction recovery stops the next prompt | `src/agent/conversation-compaction.ts#runAutomatic` | `test/unit/agent/agent-service-compaction.test.ts#blocks a prompt when the session changes during turn preparation` | `partial` |
| Enter sends while idle | `src/ui/composer-input.ts#resolveComposerAction` | `test/e2e/specs/composer-paths.e2e.ts#sends with Enter while the agent is idle` | `covered` |
| Enter steers after the current model turn | `src/ui/composer-input.ts#resolveComposerAction` | `test/e2e/specs/composer-paths.e2e.ts#steers after a successful tool call while the agent is running` | `covered` |
| Undelivered steering returns to the composer | `src/ui/chat-tabs.ts#restoreUndeliveredSteers` | `test/unit/agent/agent-service-steering.test.ts#clears queued steering when the user stops the active run`, `test/unit/chat-ui/composer-input.test.ts#strips one leading context preamble for retry display` (unit only) | `partial` |
| Shift+Enter inserts a newline | `src/ui/chat-view.ts#buildLayout` | `test/e2e/specs/composer-paths.e2e.ts#inserts a newline with Shift+Enter without sending` | `covered` |
| Queue holds a message until the turn ends; an empty draft shows Stop in its place (one round button) | `src/ui/chat-chrome.ts#syncSendAvailability` | `test/e2e/specs/composer-queue.e2e.ts#Stop on an empty draft, Queue once the user types; the queued bubble is sent after the turn`; `test/e2e/specs/composer-paths.e2e.ts#holds the Queue action until the active turn ends` | `covered` |
| A queued send is routed like a typed one: slash command, `# ` instruction, or prompt | `src/ui/chat-turn.ts#deliver` | `test/e2e/specs/composer-queue.e2e.ts#runs a queued slash command as a command and never sends it to the model`; `test/unit/chat-ui/chat-view-lifecycle.test.ts#routes queued %s like a typed one, not to the model` | `covered` |
| Closing the pane mid-turn saves the stopped turn | `src/agent/agent-service.ts#disposeAfterStop` | `test/ui/chat-sessions.test.ts#U3 #13: closing the view mid-turn records the stopped turn, so the session has no turn without an end` (happy-dom; no real-app close) | `partial` |
| Stop then send replaces the turn | `src/ui/chat-view.ts#stopActiveTurn` | `test/e2e/specs/composer-paths.e2e.ts#stops, then sends the draft as a replacement turn` | `covered` |
| Prompt is blocked when the session changes during preparation | `src/agent/prompt-turn-runtime.ts#async run(run: PromptTurnRun` | `test/unit/agent/agent-service-compaction.test.ts#blocks a prompt when the session changes during turn preparation` | `partial` |
| Inline `ask_user` card | `src/ui/chat-view.ts#renderAskUserPrompt` | `test/ui/chat-ask-user.test.ts#shows the question and choices, and a choice answers and removes the card` | `covered` |
| Long `ask_user` choices wrap inside a narrow sidebar | `src/ui/ask-user-prompt.ts#agentic-chat-ask-choice` | `test/e2e/specs/button-styles.e2e.ts#wraps long ask_user choices in a narrow sidebar and answers with the full choice` | `covered` |
| The chat's own button styles beat Obsidian's default button look, in light and dark | `src/ui/tab-strip.ts#agentic-chat-menu-item` | `test/e2e/specs/button-styles.e2e.ts#styles the chat buttons with the plugin's values in light and dark themes` | `covered` |
| A waiting `ask_user` card survives a tab switch | `src/ui/chat-view.ts#renderAskUserPrompt`; `src/ui/ask-user-prompt.ts#createAskUserPrompt` | `test/ui/p3-session-tabs.test.ts#A02-M9: a waiting ask_user card survives switching tabs` | `covered` |
| An answered question stays after the text written before it | `src/ui/assistant-bubble.ts#renderAnsweredQuestion` | `test/e2e/specs/chat-transcript.e2e.ts#U3 #15: the question shows after the text written before it` | `covered` |
| Ctrl/Cmd+Enter sends an ask-user answer | `src/ui/chat-view.ts#renderAskUserPrompt` | `test/ui/chat-ask-user.test.ts#Ctrl+Enter sends a typed answer; an empty answer is not sent` | `covered` |
| Copy response | `src/ui/assistant-bubble.ts#actionButton` | no committed check | `NONE` |
| Ask again | `src/ui/assistant-bubble.ts#actionButton` | `test/unit/chat-ui/chat-view-retry.test.ts#ChatView retry`; `test/e2e/specs/waiting-and-tabs.e2e.ts#names the attached note again on the message Ask again sends` | `partial` |
| Ask again skips subagent reports and compaction summaries | `src/agent/message-content.ts#lastUserTurn` | `test/unit/chat-ui/hunt-a01-mod3.test.ts#A01-M20: skips a subagent report when picking the last user turn`; `test/unit/chat-ui/hunt-a01-mod3.test.ts#A01-M20: skips a compaction summary when picking the last user turn` (unit only) | `partial` |
| Retry keeps image attachments | `src/ui/chat-view.ts#retryLast` | `test/unit/chat-ui/chat-view-retry.test.ts#ChatView retry` (unit only) | `partial` |
| Vault images render inline in replies | `src/ui/assistant-bubble.ts#finalizeText` | `test/ui/chat-render.test.ts#renders vault image embeds in assistant markdown and leaves code untouched` | `covered` |
| User bubble image thumbnails; click opens the vault image | `src/ui/transcript-view.ts#renderUserMessage` | `test/ui/chat-render.test.ts#shows one openable thumbnail per attached image and does not echo the sent user turn`, `test/ui/chat-render.test.ts#renders a replayed vision block as a data-URL thumbnail` | `covered` |
| Error banner Retry | `src/ui/assistant-bubble.ts#showError` | `test/ui/chat-view-states.test.ts#streaming -> error -> idle: the error shows once in the bubble with Ask again` (happy-dom); `test/ui/p3-transcript.test.ts#A02-M11: an older error has no Retry button, and the failed turn's Retry carries its message id` | `partial` |
| Retry is bound to the failed message, not just the newest turn | `src/ui/chat-turn.ts#retryLast`; `src/agent/message-content.ts#isRetryTarget` | `test/ui/p3-transcript.test.ts#A02-M11: an older error has no Retry button, and the failed turn's Retry carries its message id` | `partial` |
| Automatic compaction backs off after failure or no gain with one notice | `src/agent/conversation-compaction.ts#runAutomatic` | `test/unit/agent/p3-compaction.test.ts#skips later automatic passes after` | `partial` |
| Summary chunks stay inside the window; an empty or cut-off summary is not committed | `src/agent/compaction-chunks.ts#nextSummaryChunk`; `src/agent/compaction-summary.ts#generateSummaryWithStream` | `test/unit/agent/p3-compaction.test.ts#stops at the first empty summary chunk instead of paying for more`, `test/unit/agent/p3-compaction.test.ts#does not report ok for a summary stream stopped at length`; `test/unit/agent/hunt-a06-probes.test.ts#A06-M7: no summary chunk exceeds the input budget reserved for prompt plus output` | `partial` |
| Compaction uses the turn's planned model and retries timed-out summary requests | `src/agent/compaction-runtime.ts#AgentCompactionRuntime` | `test/unit/agent/compaction-runtime.test.ts#A06-M13: summarizer uses the planned model and thinking level for the pass`, `test/unit/agent/p3-compaction.test.ts#retries after a timed-out summary attempt instead of aborting the pass` | `partial` |
| Compaction count counts every pass | `src/agent/agent-service.ts#getCompactionCount` | `test/unit/agent/p3-compaction.test.ts#counts a second auto-compaction pass` | `partial` |
| Edit and resend a user turn | `src/ui/chat-turn.ts#editAndResend` | `test/unit/chat-ui/prompt-edit-state.test.ts#starts editing a prompt and restores the original draft on cancel` (state only) | `partial` |
| Context ring and breakdown tooltip | `src/ui/chat-chrome.ts#syncContextRing` | `test/unit/chat-ui/context-bar.test.ts#is high at 90% and above` (levels); `test/unit/chat-ui/context-breakdown.test.ts#splits the system prompt, tools, and conversation; deferred tools count as 0 tokens` (breakdown) | `partial` |
| Usage readout | `src/ui/slash/info.ts#showUsage` | no committed check | `NONE` |
| Background-tab completion notice | `src/ui/chat-tabs.ts#handleTabEvent` | no committed check | `NONE` |
| Attached chips clear when the message is sent | `src/ui/chat-turn.ts#dispatchPrompt` | `test/e2e/specs/composer-queue.e2e.ts#clears an attached chip when the message is sent`; `test/ui/composer-attachments.test.ts#puts the chips back when a steered message comes back unsent` | `covered` |
| A message queued during a queued turn still sends | `src/ui/chat-turn.ts#flushQueuedPromptIfReady` | `test/e2e/specs/composer-queue.e2e.ts#sends a message queued while an earlier queued message runs` | `covered` |
| Queued messages: bubble, pencil, X, order | `src/ui/queued-messages.ts#MessageQueue` | `test/e2e/specs/composer-queue.e2e.ts#sends three queued messages in order, one turn each`; `test/e2e/specs/composer-queue.e2e.ts#the pencil puts a queued message back in the composer, and the X deletes it` | `covered` |
| Queued texts come back in the composer after a reload | `src/ui/view-tab-state.ts#SavedTabs` | `test/ui/composer-queue.test.ts#after a reload the queued texts are in the composer, not sent` (happy-dom) | `partial` |
| Script step row and its call list | `src/ui/step-card.ts#renderScriptRunStep` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-stats-script`; `test/e2e/scenarios/codemode.scenario.ts#CODE-off-mid-chat`; `test/ui/step-script.test.ts` | `covered` |
| A script imports documents and reads stored text | `src/codemode/scriptable-tools.ts#isScriptableTool`; `src/tools/document-tools.ts#createDocumentTools` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-document-script`; `test/unit/vault-tools/document-ingest.test.ts` | `covered` |
| Stop ends a frozen script; the composer still types | `src/codemode/script-runner.ts#runScript` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-stop-frozen`; `test/e2e/specs/codemode-worker.e2e.ts` | `covered` |

## Gotchas

- Streamed text grows. Wait for a stable non-empty value, not a fixed string.
- A denied tool call still needs its follow-up scripted turn.
- The transcript grows across tests. Scope to the latest assistant turn or reset.
- `ask_user` requires a non-empty answer. The card detaches after it settles.
- "Ask again" re-runs the last user prompt. "Retry" appears only for failures
  with no text, and only on the latest turn; it carries the failed message's id.
  A turn with text and an error uses the action row instead.
- The plugin no longer shows a per-turn usage footer. Usage is in the bottom bar
  and `/usage`.
