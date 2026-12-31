# UI v2: design system

The rules the chat view is built on: tokens, the status vocabulary, and one
section per component. The transcript comes first, and colour and borders are for
the two moments that need a human: an approval and an error. Change the code and
this page together.

- **Mock:** [UI v2 mock](https://tardigrde.github.io/obsidian-agentic-chat/design/ui-v2-mock.html)
  (source: `docs/public/design/ui-v2-mock.html`).
- **Screenshots:** [light](https://tardigrde.github.io/obsidian-agentic-chat/design/ui-v2-mock-light.png),
  [dark](https://tardigrde.github.io/obsidian-agentic-chat/design/ui-v2-mock-dark.png).
- **Code:** `styles.css` (tokens), `src/ui/chat-layout.ts`, `src/ui/tab-strip.ts`,
  `src/ui/activity-line.ts`, `src/ui/approval-card.ts`.

## Tokens

All raw colours, pixel sizes, and Obsidian variables live in one `--ac-*` block
at the top of `styles.css`, which holds the exact scales. It is set on `body` and
again on `.agentic-chat-view`, so modals, settings, and the view resolve their own
theme variables. Every other rule uses only tokens.
`npm run check:css-tokens` (part of `verify -- check`) enforces it with an empty
allowlist; media query preludes may use `px`.

| Group | Tokens |
|---|---|
| Spacing | `--ac-space-0`, `-1`, `-1h`, `-2`, `-2h`, `-3`, `-3h`, `-4`, `-6`: a 4 px grid, half steps for dense rows |
| Lines | `--ac-line` 1, `--ac-line-strong` 2, `--ac-line-accent` 3 px |
| Radius | `--ac-radius-xs`, `-s`, `-m`, `-l`, `-pill` |
| Type | `--ac-font-ui`, `-small`, `-tiny`, `-body` (the reading size), `-title`, and weights; `--ac-font-body` is at least 16 px on touch |
| Surfaces | `--ac-surface`, `-raised`, `-sunken`, `--ac-border`, `--ac-hover`: text-colour tints, so both areas work |
| Text | `--ac-text`, `-muted`, `-faint`, `-on-accent`, `--ac-accent`, `--ac-link` |
| Status | `--ac-status-running`, `-needs-you`, `-error`, `-done`, `-unread`: the only five state colours |
| Tints | `--ac-tint-error`, `-needs-you`, `-done`, `-add`, `-remove`, `-running`: a `color-mix()` of a status into the surface |
| Sizes | `--ac-hit` 28 px (44 px on touch), `--ac-send` 32 px (40 px on touch), `--ac-dot`, icons |
| Motion | `--ac-motion` 160 ms (`cubic-bezier(0.2, 0.7, 0.2, 1)`); none with reduced motion |

`--ac-safe-bottom` is Obsidian's `--view-bottom-spacing` on a phone, so the
floating navbar clears the composer.

## Status vocabulary

| State | Colour | Icon |
|---|---|---|
| `running` | accent | ring spinner, a pulsing dot on a tab (hidden live line for screen readers) |
| `needs-you` | orange | hand |
| `error` | red | alert circle |
| `done` | green | check circle |
| `partial` | orange | alert triangle (activity line and step rows: a call was denied or stopped, so it did not run) |
| `unread` | accent | solid dot |

Tabs, the activity line, step rows, subagents, and the status line use these states
and no others; `unread` marks a background tab that finished while you
were away. A tab dot and the overflow button show the **most urgent** state of
their tabs: `needs-you` beats `error`, which beats `running`, which beats
`unread`.

## Header and tabs

- The header holds the tabs, the tab menu button, **New tab** (`+`), and
  **History**. Up to 5 tabs (`MAX_TABS`); each tab owns an `AgentService`. `+`
  is disabled at the cap.
- **Label.** A tab shows its number, or its **label** once named (ellipsised at
  140 px). The label is not the session name, which keeps its auto name or the
  name set in history. The label is a `tab_label` entry in the session JSONL, so
  it survives a reload, a reopen from history, and a rewrite. Tooltip:
  `Tab 2 · <session name>`.
- **Rename.** Double-click (desktop), long-press 500 ms (touch), or "Rename
  current tab". Enter or blur saves, Esc cancels, an empty name brings the number
  back. Labels are trimmed and capped at 32 characters.
- **Overflow.** Tabs that do not fit go into the menu; the active tab stays
  visible. The button reads `+N ▾` with the most urgent dot of the hidden tabs, or
  `⋯` when nothing is hidden. Menu: hidden tabs, Rename current tab, Open from
  history…, and Close current tab when more than one tab is open. An × on hover
  or focus and Delete close a tab on desktop; on touch, close is only in the
  menu.
- **Keyboard and a11y.** `role="tablist"` with roving tabindex; arrows, Home, and
  End move and activate. The status is in the `aria-label`
  (`Tab 2, Project plan, needs approval`).

## Activity line

One line per **segment**: a run of thoughts and tool calls between two texts
(U4 #1). A turn reads in event order, as on OpenCode desktop. A segment starts
when the open one already has text below it, or when a message's text comes
before its tool call.

```
[status icon] <summary> [· N failed] <elapsed> ›
```

- **Summary.** Verbs in the order they first happen, counts merged per verb:
  `Searched vault, read 4 notes, edited 1` (`src/ui/activity-summary.ts`). MCP
  tools read `used <server> ×N`, subagents `ran N subagents`. Failed steps are
  counted as `· N failed`.
- **Running:** a spinner and the current action (`Reading Meetings/…`), or
  `Thinking…`. **Needs you:** the orange hand, `· needs you`, and the waiting
  approval card below the line. **Finished:** a green check, or the red icon and
  an inline error block with Retry. A turn with no tool call and no reasoning
  hides the line.
- **Body:** thought and tool rows in event order; failed rows open by themselves,
  and a thought row opens the full trace on click (U4 #3).
- **Subagents** get a section after the line (U4 #5):
  `Subagents · 1 running · 23s`, collapsed by default, one row per child (agent,
  task, status, time, cost, Stop while it runs). A row opens the child's timeline.
  New content pins to the bottom only when the view is already there
  (`scroll-pinning.ts`).

## Inline approval card

- Renders in the transcript of the tab that asked, below the activity line, with
  the orange border and tint: a title with the action and the path, a stat line
  with the section when every edit is under one heading (`+6 −1 · in "Next
  steps"`), the preview (diff via `compactDiffLines`, capped at 400 lines,
  expandable), and **Allow**, **Always allow &lt;tool&gt;**, **Deny**.
- **Keyboard.** The card takes focus unless the composer has text or another card
  has focus. Enter allows. Esc starts the two-step deny (a reason field and
  "Confirm deny"); Enter there confirms, Esc goes back.
- **Background tabs.** The tab gets the orange dot and "needs approval" in its
  `aria-label`, and a notice fires. The card waits there and shows on switch-back;
  nothing switches tabs. A card that settles out of sight (a Stop, an abort, the
  spend cap) records its outcome on its step row on switch-back.
- **Stop, abort, or closing the tab** settles the card as stopped with
  `STOPPED_APPROVAL_REASON`. **Resolved:** the step row keeps `Allowed by you`,
  `Allowed by you (always)`, `Denied by you`, or `Stopped by you` (U4 #4). A tab
  switch keeps the line; a reload does not, because decisions are in the audit
  log, not the session.

## Ask-user card

The `ask_user` tool pauses a turn and asks a question.

- Appends to the transcript of the tab that asked, as an open block titled
  "Question from agent": the question, a waiting line, a 3-row answer box
  (placeholder "Type an answer..."), **Send answer**, and one button per offered
  choice.
- **Keyboard.** The answer box takes focus. Cmd/Ctrl+Enter sends; Enter inserts a
  newline. An empty answer is ignored and focus stays in the box.
- **Tab switch.** Unlike an approval, a question moves the view to the asking tab.
- **Settled.** The card leaves the transcript, and a record stays where the answer
  happened: "Asked you …" and "You answered …". An aborted question shows
  "Question cancelled."; the tool reports the cancellation. Hooks: `ask-user`,
  `ask-input`, `ask-submit`, `ask-record`.

## Messages

- **User:** right-aligned soft bubble (`--ac-surface-raised`), radius `l l s l`,
  at most 85 % wide. Click a sent message to edit and resend.
- **Assistant:** no container, full width, reading-size type, Obsidian's markdown
  rendering.
- **Sources:** outline pills under the answer, for the files its tools read
  (failed reads excluded), capped at 8 with `+N`.
- **Actions and meta:** copy and retry, then the per-answer meta
  `6s · 4.1k tokens · $0.0040`. Shown on hover or focus on desktop, always on
  touch; there is no global usage line.
- **Info and slash output** (`/help`, `/doctor` …) is a quiet raised card.
  **Errors** use the red tint and the alert icon.

## Composer

- One rounded card with a soft shadow and an accent focus ring: chips (explicit
  attachments only; the active note is a pointer in the prompt, not a chip), an
  auto-growing textarea (1 to 8 lines), and the toolbar.
- **Toolbar, left to right:** attach (opens the `@` note picker), **model ·
  effort** as one pill (the name opens the model picker; the muted effort value
  cycles the level, as does Alt+click), a spacer, the **context ring** with its %,
  **Safe / YOLO** (a shield, orange while YOLO, icon only on touch), and one round
  button: **Stop** on an empty draft, **Queue** once the user types, else send
  (`data-ac-state` `send`, `stop`, `queue`). Escape stops the turn;
  Enter while a turn runs steers.
- **Context ring:** % only. The breakdown is the hover tooltip on desktop; a tap,
  Enter, or Space opens it as a panel above the card, and Esc or a tap outside
  closes it. It shows the estimate and, when reported, the provider's count for
  the last reply. Deferred MCP tools are not sent, so they show as a count, not
  tokens.
- **Status line** above the card, only while it has news (`Waiting for your
  approval`, `Restored your draft`). **Queued messages:** dashed bubbles
  at the end of the chat, each with a pencil and an X.

## Other surfaces

- **Empty state:** a sparkle icon, "What should we work on?", and one line on what
  the agent can do and how `/` and `@` work. No suggestion buttons.
- **Modals:** History, model picker, install plugin, new skill, and the confirm
  modal for bulk destructive actions stay modals and use the same tokens.

## Mobile

- Same layout and components, at `--ac-hit` 44 px, body text at least 16 px (iOS
  does not zoom on focus), send 40 px. Long-press renames a tab; close is in the
  menu; turn actions are always visible.
- Covered by `test/e2e/specs/mobile-viewport.e2e.ts` (`npm run verify -- app --mobile`).

## Test hooks

Drivers select by `data-ac="<hook>"` (`src/ui/test-hooks.ts`), never by class, and
read state from `data-ac-state`.
