# Sessions and tabs

## Claims

Plain promises to a user (agreed on the date in the Status column; `draft` until the owner agrees; see [README](./README.md#claims)).

| ID | Claim | Status | Tests |
|---|---|---|---|
| SESS-1 | The tab strip holds up to five chats, and a narrow pane puts the other tabs in a +N menu. | agreed 2026-12-04 | `test/e2e/specs/tabs.e2e.ts#holds five tabs; in a 360px pane the rest go into the +N menu` |
| SESS-2 | Stop in one tab ends only that tab, and the other tab keeps working. | agreed 2026-12-04 | `test/e2e/specs/two-tab-stop.e2e.ts#stopping one tab does not abort the other tab's turn` |
| SESS-3 | A tab rename survives a reload, and the conversation name does not change. | agreed 2026-12-04 | `test/e2e/specs/tabs.e2e.ts#renames a tab by double-click; the label survives a reload and the session name does not change` |
| SESS-4 | An empty rename clears the label, so the tab shows its number again. | agreed 2026-12-04 | `test/e2e/specs/tabs.e2e.ts#clears a label with an empty name, so the tab shows its number again` |
| SESS-5 | `/sessions` opens your conversation history, where you can search, rename, load, and delete a conversation. | agreed 2026-12-04 | `test/e2e/specs/runtime-behavior.e2e.ts#reopens, renames, and deletes persisted sessions without a model call` |
| SESS-6 | Deleting a conversation asks for confirmation first. | agreed 2026-12-04 | `test/e2e/specs/session-delete-tabs.e2e.ts#asks before it deletes a conversation` |
| SESS-7 | If you delete a conversation that another tab has open, that tab keeps a valid conversation. | agreed 2026-12-04 | `test/e2e/specs/session-delete-tabs.e2e.ts#a tab whose conversation is deleted from another tab keeps a valid, listed session` |
| SESS-8 | The conversation history stays usable at phone width. | agreed 2026-12-04 | `test/e2e/specs/mobile-viewport.e2e.ts#keeps the session history modal usable at phone width` |
| SESS-9 | The arrow keys, Home, and End move between tabs. | agreed 2026-12-04 | `test/ui/tab-strip.test.ts#Left, Right, Home, and End move and activate, wrapping at the ends` |
| SESS-10 | A rewind or a compaction keeps file checkpoints, diagnostics, and entries the plugin does not know. | agreed 2026-12-08 | `test/unit/session/session-manager.test.ts#a rewind keeps the file checkpoint body, diagnostics, a legacy entry, and an unknown entry, once each` |
| SESS-11 | A conversation you open from history opens in a new tab. If a tab already has it open, the view switches to that tab, and opening the one on screen changes nothing. An empty current tab is reused. With five tabs open, it replaces the current tab and a notice tells you. | agreed 2026-12-14 | `test/e2e/specs/waiting-and-tabs.e2e.ts#opens a conversation from history in a new tab, and brings the tabs back after a reload`, `test/ui/chat-display-fixes.test.ts#keeps the running turn and its waiting approval`, `test/ui/history-tabs.test.ts#adds a tab for a conversation from history, and switches to it when it is already open`, `test/ui/history-tabs.test.ts#reuses an empty current tab`, `test/ui/history-tabs.test.ts#replaces the current tab when five tabs are open` |
| SESS-12 | After you reload the plugin or restart Obsidian, your open tabs come back, and the same tab is active. A tab whose conversation was deleted is left out. | agreed 2026-12-14 | `test/e2e/specs/waiting-and-tabs.e2e.ts#opens a conversation from history in a new tab, and brings the tabs back after a reload`, `test/ui/history-tabs.test.ts#restores the tabs and the active tab from the view state, and skips a missing conversation` |
| SESS-13 | I can switch a chat's profile from the model pill or `/model`. Other chats don't change. | agreed 2026-12-22 | `test/e2e/specs/model-profiles.e2e.ts#switches one chat to another profile from the model pill; the other chat stays`, `test/unit/chat-ui/model-switch.test.ts#offers the profiles in an Ollama chat, and moves only this chat (#782, #673)` |
| SESS-14 | If a chat's profile is deleted or has no key, I can still read the chat, but I must pick a profile before sending. | agreed 2026-12-22 | `test/e2e/specs/model-profiles.e2e.ts#keeps a chat readable when its profile is deleted, sends nothing, and asks for another profile`, `test/unit/agent/per-chat-model.test.ts#a chat whose profile has no key sends nothing, keeps its profile, and says what to do (#673)`, `test/unit/agent/model-profiles.test.ts#sends nothing after the profile is deleted, and works again on the picked one` |
| SESS-15 | If I close or leave a chat while it works, it says so when I open it again. My message is still there, with Retry. | draft | `test/ui/turn-end-log.test.ts#a chat that was closed while it worked says so when it opens again, with the message and Retry`, `test/ui/turn-end-log.test.ts#leaving the only chat while it works (close, /new) writes the reason in the old chat, and nothing in the new one`, `test/ui/turn-end-log.test.ts#leaving a chat while a card waits writes nothing, and says why the turn ended, with Retry`, `test/ui/turn-end-log.test.ts#a turn that ignores its stop does not block the next chat` |

## Sub-features

- Up to five independent tabs, each with its own session and agent service.
- Tab add, switch, close, rename (tab label), status dots, `+N` overflow menu.
- Header **New tab** (`+`) and **Conversation history** buttons.
- Conversation history modal: search, load, rename, delete.
- `/new`, `/sessions`, `/sessions clear --confirm`, and `/export`.
- Session persistence and reload from JSONL.
- Mobile layout for the history modal.

## How to get to it (user view)

- Header row above the transcript: click a tab to switch, `+` to add, `x` (on
  hover or focus, desktop only) to close. Left/Right/Home/End move between tabs.
- A tab shows its number, or its label once the user names it. The label is a
  `tab_label` entry in the session JSONL; the session name does not change.
- Rename: double-click (desktop), long-press 500 ms (touch), or the tab menu
  item "Rename current tab". Enter or blur saves, Esc cancels, empty clears; an
  IME composition keeps its Enter/Escape first.
- The tab menu (`+N ▾` when tabs are hidden, `⋯` otherwise) lists hidden tabs,
  then Rename current tab, Open from history…, and Close current tab when more
  than one tab is open.
- Status dots, most urgent first: needs you, error, working, new reply.
- Commands: `/new`, `/sessions`, `/export`.
- Command palette: `Agentic Chat: New conversation`.

## Driving it with the probe harness

```ts
await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
await browser.execute(() => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[1]?.click());
await $(".agentic-chat-session-list").waitForExist();
```

- Hooks: `[data-ac="tab"]` (with `is-active`, `is-overflow`, and `data-ac-state`
  = `needs-you|error|running|unread|idle`), `tab-label`, `tab-input`, `tab-add`,
  `tab-close`, `tab-overflow`, `tab-menu`.
- Type into the rename input with `browser.keys`: WebDriver's `clearValue`
  blurs the input, and blur commits the rename.
- Open history through `/sessions` in a deterministic spec. The header history
  button has no direct helper.
- Session rows: `.agentic-chat-session-row`, `.agentic-chat-session-main`,
  `.agentic-chat-session-rename`, `.agentic-chat-session-delete`,
  `.agentic-chat-session-search`.
- Export writes a note under `Agentic Chat Exports/`. Assert with
  `browser.executeObsidian`. Do not rely on the info block alone.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| Tab strip renders | `src/ui/chat-view.ts#syncTabStrip` | `test/e2e/specs/tabs.e2e.ts#puts the tabs in a header row above the transcript` | `covered` |
| Rename a tab (double-click; label persists, name stays) | `src/ui/tab-strip.ts#beginRename` | `test/e2e/specs/tabs.e2e.ts#renames a tab by double-click; the label survives a reload and the session name does not change` | `covered` |
| IME Enter/Escape in a tab or conversation rename waits for composition | `src/ui/tab-strip.ts#beginRename`; `src/ui/session-list-modal.ts#beginRename` | `test/ui/mobile-touch-controls.test.ts#does not commit or cancel a tab rename on a composing Enter or Escape`; `test/ui/session-list-modal.test.ts#ignores IME composing Enter and Escape during a rename (A03-M18)` | `partial` |
| Mobile rename inputs stay at 16px so iOS does not zoom | `src/ui/tab-strip.ts#beginRename`; `src/ui/session-list-modal.ts#beginRename` | `test/ui/mobile-css-targets.test.ts#keeps the tab and session rename inputs at body size on mobile so iOS does not zoom`; `test/e2e/specs/mobile-viewport.e2e.ts#keeps the tab rename input at 16px on a phone so iOS does not zoom` | `covered` |
| Rename from the tab menu; Esc cancels | `src/ui/tab-strip.ts#renderMenu` | `test/e2e/specs/tabs.e2e.ts#renames the current tab from the menu; Esc cancels` | `covered` |
| Long-press rename on touch | `src/ui/tab-strip.ts#wireLongPress` | `test/e2e/specs/tabs.e2e.ts#long-press renames on touch, and the close button is only in the menu there` (synthetic touch pointer event) | `partial` |
| Five tabs, `+N` overflow menu | `src/ui/tab-strip.ts#layout` | `test/e2e/specs/tabs.e2e.ts#holds five tabs; in a 360px pane the rest go into the +N menu` | `covered` |
| Tab label is its own JSONL field | `src/session/session-manager.ts#appendTabLabel` | `test/unit/session/session-tab-label.test.ts#stores the label as a tab_label entry and keeps the session name` (unit); the reload half is in `test/e2e/specs/tabs.e2e.ts#renames a tab by double-click; the label survives a reload and the session name does not change` | `partial` |
| `+` adds a tab, and its chip shows at once | `src/ui/chat-tabs.ts#addTab` | `test/e2e/specs/multi-tab-approval.e2e.ts#keeps a background tab's approval in that tab with an orange dot (no auto-switch)`; `test/ui/send-feels-fast.test.ts#shows the new tab while its conversation is still being made` | `covered` |
| Switch between tabs | `src/ui/chat-view.ts#switchToTab` | `test/e2e/specs/multi-tab-approval.e2e.ts#keeps a background tab's approval in that tab with an orange dot (no auto-switch)` | `covered` |
| Status dot on a tab (most urgent wins) | `src/ui/tab-status.ts#tabStatus` | `test/unit/chat-ui/tab-status.test.ts#picks one status per tab, most urgent first` (unit only) | `partial` |
| Needs-you tab dot | `src/ui/tab-strip.ts#renderTab` | `test/e2e/specs/multi-tab-approval.e2e.ts#keeps a background tab's approval in that tab with an orange dot (no auto-switch)` | `covered` |
| `+N` dot shows the most urgent hidden status | `src/ui/tab-strip.ts#renderOverflowButton` | `test/ui/tab-strip.test.ts#hidden tabs go into +N, and its dot shows the most urgent hidden status` (happy-dom, stubbed widths) | `partial` |
| Arrow keys, Home, End move and activate (roving tabindex) | `src/ui/tab-strip.ts#onTabKey` | `test/ui/tab-strip.test.ts#Left, Right, Home, and End move and activate, wrapping at the ends`; focus ring: `test/e2e/specs/tabs.e2e.ts#keyboard focus on a tab shows its ring inside the strip, not clipped` | `covered` |
| Delete closes the focused tab | `src/ui/tab-strip.ts#onTabKey` | `test/ui/tab-strip.test.ts#Delete closes the focused tab from the keyboard (when more than one is open)` (happy-dom) | `partial` |
| A rename follows its tab when tabs change | `src/ui/tab-strip.ts#render` | `test/ui/tab-strip.test.ts#a rename follows its tab when an earlier tab closes, and the strip does not freeze` (happy-dom) | `partial` |
| `x` closes a tab | `src/ui/tab-strip.ts#renderTab` | `test/e2e/specs/multi-tab-approval.e2e.ts#settles the pending card and drops the dot when the background tab is closed` (calls `closeTab`, does not click `x`) | `partial` |
| Closing the last tab starts a new conversation | `src/ui/chat-tabs.ts#closeTab` | `test/unit/chat-ui/chat-view-tabs.test.ts#starts a new conversation instead of closing the only tab` (unit only) | `partial` |
| Only tab menu hides Close current tab | `src/ui/tab-strip.ts#renderMenu` | `test/e2e/specs/tabs.e2e.ts#hides Close current tab in the menu while only one tab is open`, `test/ui/p3-session-tabs.test.ts#A03-M27: the tab menu hides Close current tab when only one tab is open` | `covered` |
| Deleting the active conversation resets its pane | `src/ui/chat-actions.ts#deleteSessionFromList` | `test/ui/p3-session-tabs.test.ts#A03-M5: deleting the open conversation resets the pane to the fresh session` | `covered` |
| Late session swap does not reset another tab | `src/ui/session-activation-coordinator.ts#SessionActivationCoordinator` | `test/ui/p3-session-tabs.test.ts#A03-M6: a late session swap in tab A does not reset tab B`, `test/unit/session/p3-session.test.ts#does not reset the pane for a session swap that completes after a tab switch` | `covered` |
| A tab switch keeps a waiting ask_user card | `src/ui/chat-view.ts#renderAskUserPrompt` | `test/ui/p3-session-tabs.test.ts#A02-M9: a waiting ask_user card survives switching tabs` | `covered` |
| Background error shows on switch-back | `src/ui/chat-view.ts#renderActiveTab` | `test/ui/p3-session-tabs.test.ts#A03-M14: a background spend-cap error shows on switch-back` | `covered` |
| Empty tabs are not restored; unloadable ones get a notice | `src/ui/view-tab-state.ts#SavedTabs`; `src/ui/chat-actions.ts#restoreTabs` | `test/ui/p3-session-tabs.test.ts#A03-M23: a tab with no message is not stored or restored`, `test/ui/p3-session-tabs.test.ts#A03-M26: a saved tab that cannot load shows a notice` | `covered` |
| A double History click opens one modal | `src/ui/session-workflow-controller.ts#SessionWorkflowController` | `test/ui/p3-session-tabs.test.ts#A03-M21: double-clicking History while the list reads stacks one modal` | `covered` |
| New conversation in the active tab (`/new`, palette; the header button is gone in UI v2) | `src/ui/chat-view.ts#startNewConversation` | `test/ui/chat-sessions.test.ts#history lists the earlier conversation and loading it restores the transcript` (happy-dom) | `partial` |
| Header history button | `src/ui/chat-view.ts#buildLayout` | `test/ui/chat-sessions.test.ts#history lists the earlier conversation and loading it restores the transcript` (happy-dom) | `partial` |
| `/new` | `src/ui/chat-turn.ts#dispatchPrompt` | `test/unit/session/session-actions.test.ts#makeActions` (unit only) | `partial` |
| `/sessions` opens history | `src/ui/chat-turn.ts#dispatchPrompt` | `test/e2e/specs/runtime-behavior.e2e.ts#reopens, renames, and deletes persisted sessions without a model call` | `covered` |
| Search conversations | `src/ui/session-list-modal.ts#onOpen` | `test/e2e/specs/runtime-behavior.e2e.ts#reopens, renames, and deletes persisted sessions without a model call` | `covered` |
| Rename a conversation | `src/ui/session-list-modal.ts#beginRename` | `test/e2e/specs/runtime-behavior.e2e.ts#reopens, renames, and deletes persisted sessions without a model call` | `covered` |
| Escape cancels a conversation rename and keeps the window open | `src/ui/session-list-modal.ts#beginRename` | `test/e2e/specs/runtime-behavior.e2e.ts#Escape cancels a rename and keeps the history window open; the next Escape closes it`; `test/e2e/specs/mobile-viewport.e2e.ts#does not save a history rename that Escape cancels, and keeps the window open, at phone width` | `covered` |
| Delete a conversation | `src/ui/session-list-modal.ts#confirmDelete` | `test/e2e/specs/runtime-behavior.e2e.ts#reopens, renames, and deletes persisted sessions without a model call` | `covered` |
| Clear all conversations | `src/ui/session-workflow-controller.ts#async run(arg: string)` | `test/e2e/specs/session-delete-tabs.e2e.ts#/sessions clear in one tab leaves the other tab on a valid, listed session` | `covered` |
| Delete a conversation that another tab has open | `src/ui/chat-actions.ts#deleteSessionFromList` | `test/e2e/specs/session-delete-tabs.e2e.ts#a tab whose conversation is deleted from another tab keeps a valid, listed session` | `covered` |
| A deleted conversation goes to the vault `.trash` | `src/session/session-manager.ts#trashSessionFile` | `test/e2e/specs/session-delete-tabs.e2e.ts#a tab whose conversation is deleted from another tab keeps a valid, listed session` | `covered` |
| History lists an unreadable session file (delete only) | `src/session/session-manager.ts#unreadableSessionInfo`; `src/ui/session-list-modal.ts#createRow` | `test/e2e/specs/session-delete-tabs.e2e.ts#history shows an unreadable session file as a row the user can delete` | `covered` |
| A background tab loading a session during clear starts fresh | `src/agent/session-actions.ts#releaseDeletedSession` | `test/unit/session/session-actions.test.ts#resets a background tab whose in-flight load landed on a cleared session` (unit only) | `partial` |
| History shows an error when listing fails | `src/ui/session-workflow-controller.ts#openList` | `test/unit/session/session-workflow-controller.test.ts#shows an error, and does not reject, when listing conversations fails` (unit only) | `partial` |
| `/export` | `src/ui/slash/session.ts#exportSession` | `test/unit/session/session-export.test.ts#session export`; `test/ui/export-command.test.ts#/export json writes the session file as it is on disk, and every line parses` | `partial` |
| Reload a persisted session | `src/ui/slash/session.ts#exportSession` | `test/e2e/specs/runtime-behavior.e2e.ts#reopens, renames, and deletes persisted sessions without a model call` | `covered` |
| Send waits for an in-flight session swap | `src/agent/session-actions.ts#commitSessionChange` | `test/unit/agent/agent-service-compaction.test.ts#blocks a prompt when the session changes during turn preparation` | `partial` |
| Failed swap restores the previous session or recovers on next send | `src/agent/session-actions.ts#recoverLiveSession` | `test/unit/session/session-actions.test.ts#name: "new session"`; `test/unit/session/session-actions.test.ts#restores the previous session when the targeted load fails after detach` | `partial` |
| Queued messages go back to the composer on session change | `src/ui/session-activation-coordinator.ts#startNewConversation`; `src/ui/chat-view.ts#handleSlashCommand` | `test/unit/chat-ui/chat-view-lifecycle.test.ts#clears an armed queued prompt when the session changes`; `test/ui/composer-queue.test.ts#a new conversation gives the queued texts back and sends none`; `test/unit/chat-ui/chat-view-lifecycle.test.ts#clears a queued prompt before deleting the active session` | `partial` |
| A queued prompt flushes once the swap is live | `src/ui/chat-view.ts#submit` | `test/unit/chat-ui/chat-view-lifecycle.test.ts#does not flush a queued prompt while the session swap is not live` | `partial` |
| Compaction rewrite rejects a changed session | `src/agent/compaction-runtime.ts#AgentCompactionRuntime` | `test/unit/agent/compaction-runtime.test.ts#keeps guard stop notices out of the summary prompt (#283)`; `test/unit/session/session-invariants.test.ts#rejects a rewrite bound to a session that changed during the write` | `partial` |
| A crash during rewrite keeps the old transcript or the new one | `src/session/session-manager.ts#replaceSessionFile` | `test/unit/session/session-rewrite-atomic.test.ts#keeps the original session when the rewrite write is torn` (unit only) | `partial` |
| A slow append stays in its original session file | `src/session/session-manager.ts#appendEntry` | `test/unit/session/session-invariants.test.ts#does not append a slow entry to the new session after a swap` | `partial` |
| Open from history in a new tab; switch when already open | `src/ui/chat-actions.ts#loadSession` | `test/e2e/specs/waiting-and-tabs.e2e.ts#opens a conversation from history in a new tab, and brings the tabs back after a reload` | `covered` |
| Open tabs come back after a reload | `src/ui/chat-actions.ts#restoreTabs` | `test/e2e/specs/waiting-and-tabs.e2e.ts#opens a conversation from history in a new tab, and brings the tabs back after a reload`; `test/e2e/specs/waiting-and-tabs.e2e.ts#brings back a new tab whose first turn still waits for approval when the plugin reloads` | `covered` |
| History modal at phone width | `src/ui/session-list-modal.ts#onOpen` | `test/e2e/specs/mobile-viewport.e2e.ts#keeps the session history modal usable at phone width` | `covered` |
| History opens with no screen keyboard; only the rows scroll | `src/ui/session-list-modal.ts#onOpen` | `test/ui/native-sidebar.test.ts#focuses the history search only where no screen keyboard opens`; `test/ui/css-touch-and-wrap.test.ts#scrolls only the history rows, so the search stays on top` | `partial` |
| Delete asks to confirm | `src/ui/session-list-modal.ts#confirmDelete` | `test/e2e/specs/session-delete-tabs.e2e.ts#asks before it deletes a conversation`; `test/e2e/specs/mobile-viewport.e2e.ts#keeps the session history modal usable at phone width` | `covered` |

## Gotchas

- `MAX_TABS` is 5. The `+` button is disabled at the cap.
- The `x` control exists only when more than one tab is open. Closing the last
  tab resets the view to a fresh conversation instead.
- The view does not load a session twice when another tab already has it open.
  It switches to the existing tab.
- Open tabs are in the leaf's view state (`openTabs`, `activeTab`), not in the
  plugin settings. Obsidian hands it back after `onOpen`.
- Rename commits on Enter or blur. Escape cancels.
- Delete asks first. After the confirm it removes the row before the file
  operation finishes. A failure restores
  the row. Deleting the active conversation resets the pane to the fresh session.
- A tab with no message is not kept across a reload; a saved tab that fails to
  load shows a notice.
- A tab switch or close invalidates late completions from the previous tab's
  session swap, and a second History open while listing is ignored.
- Closing the last tab resets the view to a fresh conversation. The menu hides
  Close current tab while only one tab is open.
- Export needs at least one user/assistant turn and writes a Markdown note.
- The tab `x` has no direct e2e helper. A proof that calls `closeTab()` is not
  proof of the click target.
