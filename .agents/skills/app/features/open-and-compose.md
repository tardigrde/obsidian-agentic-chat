# Open and compose

## Claims

Plain promises to a user (agreed on the date in the Status column; `draft` until the owner agrees; see [README](./README.md#claims)).

| ID | Claim | Status | Tests |
|---|---|---|---|
| OPEN-1 | Press Enter with text in the composer and the message sends while the agent is idle. | agreed 2026-12-04 | `test/e2e/specs/composer-paths.e2e.ts#sends with Enter while the agent is idle` |
| OPEN-2 | Press Shift+Enter to add a new line without sending the message. | agreed 2026-12-04 | `test/e2e/specs/composer-paths.e2e.ts#inserts a newline with Shift+Enter without sending` |
| OPEN-3 | Send selection to chat puts the selected editor lines in the composer and sends nothing. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#puts selected editor lines into the composer and sends nothing` |
| OPEN-4 | The active note goes to the model as a pointer, not as a full attachment. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#shows no active-note chip for any note (the model gets a pointer, not a chip) (U7 #4)`, `test/unit/agent/context-builder.test.ts#points at the active note without sending its text, and attaches explicit notes in full (U7 #4)` |
| OPEN-5 | An ignored (private) note is not attached or named to the model automatically. | agreed 2026-12-04 | `test/e2e/specs/runtime-behavior.e2e.ts#does not auto-attach an ignored active note` |
| OPEN-6 | Type `/sta` and the autocomplete menu opens above the input card, fully visible. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#renders the /sta autocomplete menu above the input card, fully visible` |
| OPEN-7 | Click the attach button and it adds `@` and opens the note picker. | agreed 2026-12-04 | `test/e2e/specs/design-tokens.e2e.ts#opens the @ note picker from the attach button` |
| OPEN-8 | Press Ctrl+W in the composer to delete the previous word and keep the chat pane open. | agreed 2026-12-04 | `test/e2e/specs/chat-transcript.e2e.ts#U3 #7: Ctrl+W in the composer deletes the previous word and keeps the pane open` |
| OPEN-9 | On a phone in the sidebar drawer, the composer stays above the keyboard. | agreed 2026-12-04 | `test/e2e/specs/mobile-viewport.e2e.ts#lifts the composer above the keyboard in the sidebar drawer (U7 #1)` |
| OPEN-10 | The effort knob offers only what the active model supports: Default (the provider decides), Off when the model can turn reasoning off, then its levels. A new install starts on Default. | agreed 2026-12-08 | `test/e2e/specs/smoke.e2e.ts#mounts the chat view with a reachable composer and its toolbar`, `test/unit/agent/reasoning-effort.test.ts` |

## Sub-features

- Entry points: ribbon icon, command palette, editor selection menu, single-file
  and multi-file context menus.
- Composer card: tab strip, textarea, context chip row, send and stop controls.
- Keyboard: Enter sends, Shift+Enter inserts a newline, ArrowUp/ArrowDown recall
  sent messages, Escape or the visible Cancel button cancels a prompt edit. On a
  phone Return inserts a newline and only **Send** sends.
- Autocomplete trigger for slash commands, skills, and `@` mentions.
- Attachments: active note, selected text, files, folders, images, and
  drag-and-drop.
- Empty-state suggestion chips.
- Send selection or note to chat (editor command).

## How to get to it (user view)

- Click the ribbon icon (`messages-square`, "Open agentic chat").
- Command palette: `Agentic Chat: Open chat`, `Agentic Chat: New conversation`,
  or `Agentic Chat: Send selection or note to chat`.
- Right-click a text selection in the editor: **Send selection to Agentic Chat**.
- Right-click a note or folder: **Send to Agentic Chat**. Multi-select adds
  **Send files to Agentic Chat**.
- Type in the composer at the bottom of the chat view.

## Driving it with the probe harness

```ts
await browser.executeObsidianCommand("agentic-chat:open-chat");
await $(".agentic-chat-view").waitForExist();

await $(".agentic-chat-input").setValue("hello");
await $(".agentic-chat-send").click();
```

- Submit through the send button, not a synthesized Enter key. The send button
  uses the same `submit()` route and avoids key-synthesis differences.
- Active note: open a Markdown note with `browser.executeObsidian`. There is no chip (U7 #4);
  the model gets a pointer. Read it from `state.lastSentPrompt`.
- Send to chat: select editor text, run `agentic-chat:send-to-chat`, check the
  `path:from-to` chip in the composer.
- There is no helper for real drag-and-drop, the ribbon, or the context menus.
  Drive those through the Obsidian UI if you add a check. Do not fake the
  handler.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| Ribbon icon | `src/main.ts#onload` | no committed check | `NONE` |
| Command palette: Open chat | `src/main.ts#id: "open-chat"` | `test/e2e/specs/smoke.e2e.ts#mounts the chat view with a reachable composer and its toolbar` | `covered` |
| Command palette: New conversation | `src/main.ts#id: "new-conversation"` | `test/unit/session/session-actions.test.ts#makeActions` (unit only) | `partial` |
| Command palette: Send selection or note to chat; send-to-chat | `src/main.ts#id: "send-to-chat"` | `test/e2e/specs/smoke.e2e.ts#puts selected editor lines into the composer and sends nothing` | `covered` |
| Editor selection context menu | `src/main.ts#registerContextMenus` | no committed check | `NONE` |
| File context menu | `src/main.ts#registerContextMenus` | no committed check | `NONE` |
| Files context menu (multi-select) | `src/main.ts#registerContextMenus` | no committed check | `NONE` |
| Composer card mounts | `src/ui/chat-view.ts#buildLayout` | `test/e2e/specs/smoke.e2e.ts#mounts the chat view with a reachable composer and its toolbar` | `covered` |
| Empty state (no suggestions, removed in UI v2) | `src/ui/chat-view.ts#renderEmptyState` | `test/ui/chat-view-states.test.ts#idle: empty state, Send, no Stop, no working indicator` (happy-dom); `test/e2e/specs/design-tokens.e2e.ts#centers the empty state in a 700 px pane` | `covered` |
| Chat type: answer and user text in the interface font and size | `src/ui/assistant-bubble.ts#"agentic-chat-text"` (styles: `--ac-font-body`) | `test/e2e/specs/design-tokens.e2e.ts#renders the answer and the user turn in the interface font and size, not the editor's` | `covered` |
| Chat tables in the chat size, not the editor size | `src/ui/assistant-bubble.ts#"agentic-chat-text"` (styles: `--table-text-size`) | `test/e2e/specs/design-tokens.e2e.ts#renders the answer and the user turn in the interface font and size, not the editor's` | `covered` |
| Composer lifts above the phone keyboard in the sidebar drawer (U7 #1) | `src/ui/chat-layout.ts#"composer-card"` (styles: `.is-phone .workspace-drawer .agentic-chat-view`) | `test/e2e/specs/mobile-viewport.e2e.ts#lifts the composer above the keyboard in the sidebar drawer (U7 #1)` | `covered` |
| No second keyboard room in Obsidian 1.16's phone sidebar page | `src/ui/chat-layout.ts#"composer-card"` (styles: `body.is-sidebar-web-view.has-native-chrome.is-phone`) | `test/e2e/specs/mobile-viewport.e2e.ts#adds no keyboard room in Obsidian 1.16's own sidebar page` | `covered` |
| Windows and the mode menu stay over the chat in that sidebar page | `src/ui/sidebar-window.ts#fitPhoneSidebar`; `src/ui/mode-control.ts#openModeMenu` | `test/ui/native-sidebar.test.ts#marks the sidebar page as active when the chat there is touched` (happy-dom; CI has no iOS) | `partial` |
| Composer clear of the desktop status bar; 12 px gap on a phone | `src/ui/chat-layout.ts#"composer-card"` (styles: `body:not(.is-phone) .agentic-chat-view`) | `test/e2e/specs/design-tokens.e2e.ts#keeps the composer card clear of the status bar on desktop (U2)` | `covered` |
| Attach button opens the @ picker | `src/ui/composer-controller.ts#openMentionPicker` | `test/e2e/specs/design-tokens.e2e.ts#opens the @ note picker from the attach button` | `covered` |
| Per-answer meta (time · tokens · cost) | `src/ui/format.ts#formatTurnMeta` | `test/e2e/specs/design-tokens.e2e.ts#shows the per-answer meta in the turn actions and no global usage line` | `covered` |
| Effort knob: Default, Off, and the model's levels; click cycles | `src/ui/chat-chrome.ts#syncEffortKnob`; `src/llm/models.ts#thinkingChoices` | `test/e2e/specs/smoke.e2e.ts#mounts the chat view with a reachable composer and its toolbar`; `test/unit/agent/reasoning-effort.test.ts` (choices from a recorded LiteLLM probe, body sent) | `covered` |
| Context ring (% only, no click) | `src/ui/chat-chrome.ts#syncContextRing` | `test/e2e/specs/smoke.e2e.ts#mounts the chat view with a reachable composer and its toolbar` | `partial` |
| Enter sends while idle | `src/ui/chat-view.ts#buildLayout` | `test/e2e/specs/composer-paths.e2e.ts#sends with Enter while the agent is idle` | `covered` |
| Enter steers while the agent runs | `src/ui/composer-input.ts#resolveComposerAction` | `test/e2e/specs/composer-paths.e2e.ts#steers after a successful tool call while the agent is running` | `covered` |
| Shift+Enter inserts a newline | `src/ui/chat-view.ts#buildLayout` | `test/e2e/specs/composer-paths.e2e.ts#inserts a newline with Shift+Enter without sending` | `covered` |
| Phone Return inserts a newline; only Send sends | `src/ui/chat-layout.ts#buildLayout` | `test/e2e/specs/mobile-viewport.e2e.ts#adds a newline on phone Return; only Send sends`; `test/ui/mobile-touch-controls.test.ts#keeps Enter as a newline on a phone; only Send sends` | `covered` |
| A Cancel button ends a prompt edit on touch | `src/ui/chat-layout.ts#buildLayout`; `src/ui/composer-controller.ts#beginEdit` | `test/ui/mobile-touch-controls.test.ts#shows a Cancel button while editing; tapping it restores the draft` | `partial` |
| Ctrl+W deletes the previous word (the pane stays open; Cmd+W on macOS is untouched) | `src/ui/composer-keys.ts#deletePreviousWord` | `test/e2e/specs/chat-transcript.e2e.ts#U3 #7: Ctrl+W in the composer deletes the previous word and keeps the pane open` | `covered` |
| A click on the chat pane, or a switch back to it, focuses the composer | `src/ui/chat-view.ts#focusComposerOnReturn` | `test/e2e/specs/chat-transcript.e2e.ts#U3 #6: a click on the chat pane, or a switch back to it, focuses the composer` | `covered` |
| Send button | `src/ui/chat-layout.ts#cls: ["agentic-chat-send", "agentic-chat-round", "mod-cta"]` | `test/e2e/specs/approval-deterministic.e2e.ts#asks before a scripted edit and undo restores the prior text` | `covered` |
| ArrowUp/ArrowDown recall | `src/ui/chat-view.ts#buildLayout` | `test/unit/chat-ui/composer-history.test.ts#recalls older entries with Up and swallows Up at the oldest entry without wrapping` (unit only) | `partial` |
| Escape cancels edit | `src/ui/chat-view.ts#buildLayout` | `test/unit/chat-ui/prompt-edit-state.test.ts#starts editing a prompt and restores the original draft on cancel` (unit only) | `partial` |
| Autocomplete menu opens | `src/ui/composer-controller.ts#updateAutocomplete` | `test/e2e/specs/smoke.e2e.ts#renders the /sta autocomplete menu above the input card, fully visible` | `covered` |
| Autocomplete keys | `src/ui/autocomplete-menu.ts#handleKey` | no committed check | `NONE` |
| `@` mention autocomplete | `src/ui/autocomplete.ts#detectQuery` | `test/unit/chat-ui/autocomplete.test.ts#detects a mention after whitespace mid-message` (detection only) | `partial` |
| Drag-and-drop attach | `src/ui/chat-view.ts#handleDrop` | `test/unit/chat-ui/drag-drop.test.ts#parseDroppedVaultPath` (parser only) | `partial` |
| Active note pointer, no chip (path, selection, open notes; text not sent) (U7 #4) | `src/ui/context-builder.ts#activeNotePointer` | `test/e2e/specs/smoke.e2e.ts#shows no active-note chip for any note (the model gets a pointer, not a chip) (U7 #4)` (chip absence; the pointer text is `test/unit/agent/context-builder.test.ts#points at the active note without sending its text, and attaches explicit notes in full (U7 #4)`) | `covered` |
| Ignored active note stays out | `src/ui/active-note.ts#autoActiveNotePath` | `test/e2e/specs/runtime-behavior.e2e.ts#does not auto-attach an ignored active note` | `covered` |
| Remove an attachment chip | `src/ui/chat-view.ts#renderChips` | `test/ui/context-chip-renderer.test.ts#wires remove callbacks to the matching chip` (unit only) | `partial` |
| Image attachment guard: one notice per drop; image input from the OpenRouter catalog | `src/ui/composer-controller.ts#noticeNoImages`; `src/llm/models.ts#buildModel` | `test/ui/composer-drop.test.ts#U3 #8: repeated drops of an image on a text-only model show one notice, not one per drop`; `test/unit/agent/models.test.ts#U3 #8 / U4 #6: image input unless the catalog says text-only; unknown models allow images` (no real-app drop) | `partial` |

## Gotchas

- `setValue` alone does not submit. Click `.agentic-chat-send`.
- `event.isComposing` blocks Enter during IME composition. Do not assert a send
  in the middle of a composition event.
- The chat view debounces autocomplete by 120 ms in `src/ui/chat-view.ts#cancelAutocomplete`.
  Wait for `.agentic-chat-autocomplete`, not for a fixed delay.
- The plugin names no active note for ignored notes, non-Markdown
  files, and standing-instruction files such as `AGENTS.md`.
- A real drag uses Obsidian's internal drag manager. The parser unit test covers
  path handling only. It does not prove the drop gesture.
- The folder attachment picker is reachable only from the unused folder menu.
  Do not claim that users can reach it.
