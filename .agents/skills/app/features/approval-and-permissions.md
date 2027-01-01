# Approval and permissions

## Claims

Plain promises to a user (agreed on the date in the Status column; `draft` until the owner agrees; see [README](./README.md#claims)).

| ID | Claim | Status | Tests |
|---|---|---|---|
| APPR-1 | In Safe mode, a change to the vault shows an approval card inside the chat turn, not in a separate window. | agreed 2026-12-04 | `test/e2e/specs/activity-line.e2e.ts#renders an approval as an inline card below the activity line, never a modal` |
| APPR-2 | The card previews an edit as the exact added and removed lines, with a count. | agreed 2026-12-04 | `test/ui/approval-card.test.ts#previews an edit as an exact diff with a +/- stat and expandable context; Allow settles once` |
| APPR-3 | The card previews a delete as a move to trash, and a rename as the old path to the new path. | agreed 2026-12-04 | `test/ui/approval-card.test.ts#previews a delete as a trash move and a rename as from -> to` |
| APPR-4 | With the keyboard, Enter allows the call and Esc starts the deny. | agreed 2026-12-04 | `test/ui/approval-card.test.ts#Enter allows; Esc arms the deny, and Enter in the reason confirms it with the reason` |
| APPR-5 | The first click on Deny opens an optional reason box. A second click, or Enter, denies the call and sends the reason to the model. Esc closes the box and the card stays. The change does not happen. | agreed 2026-12-04 | `test/e2e/specs/approval-deterministic.e2e.ts#continues after a denied scripted write without creating the note`, `test/ui/chat-view-states.test.ts#approval pending -> Deny twice with a reason: the tool does not run and the reason reaches the model` |
| APPR-6 | Stop while a card waits settles it as stopped and writes nothing. | agreed 2026-12-04 | `test/e2e/specs/approval-deterministic.e2e.ts#resolves the approval card as stopped when the user stops the turn` |
| APPR-7 | Allow in this chat stops asking for that tool in this chat only, and never changes settings. | agreed 2026-12-04 | `test/e2e/specs/approval-deterministic.e2e.ts#Allow in this chat stops asking in this chat only, and never writes settings (A5)` |
| APPR-8 | An approval in a background tab waits in that tab with a slowly pulsing orange dot, and the tab does not switch. | agreed 2026-12-04 | `test/e2e/specs/multi-tab-approval.e2e.ts#keeps a background tab's approval in that tab with an orange dot (no auto-switch)` |
| APPR-9 | A path outside the vault is refused before any card, and the model gets the real error. | agreed 2026-12-04 | `test/e2e/specs/approval-deterministic.e2e.ts#refuses a path outside the vault before any card, and the model gets the real error (A4, A13)` |
| APPR-10 | The agent can read a hidden file, or a file in a hidden folder, by its exact path. It does not list hidden files. A rule in Ignored paths, or the protected folders (`.obsidian`, `.git`, `.trash`), still hides it. | agreed 2026-12-08 | `test/unit/vault-tools/vault-dot-folders.test.ts#read falls back to the adapter for files under stale dot-folders` |
| APPR-11 | A per-tool or MCP server Deny wins over YOLO, for vault and MCP tools. | agreed 2026-12-11 | `test/unit/settings/modes.test.ts#yolo turns a change tool's ask into allow, but a per-tool Deny still wins (APPR-11)`, `test/unit/settings/modes.test.ts#yolo keeps an MCP server Deny and an MCP per-tool Deny (APPR-11)` |
| APPR-12 | A tool set to Deny is not offered to the model: it is absent from the tool list and the search catalog, the prompt names it as turned off, and a direct call is still refused by the gate. | agreed 2026-12-09 | `test/unit/agent/tool-visibility.test.ts#sends a denied MCP tool to the MCP settings and names its server`, `test/unit/agent/runtime-resource-state.test.ts#hides a denied deferred tool from the prompt catalog, search_tools, and a direct call (#541)`, `test/unit/agent/agent-replay.test.ts#hides a denied tool from the model, says so in the prompt, and persists a stray call` |
| APPR-13 | There is no setting that lets every change run without asking. In Safe mode a vault change asks; YOLO, a per-tool Allow, or Auto when it is sure I asked for the change, are the only ways to skip the question. | agreed 2026-12-23 | `test/unit/settings/global-approval-policy.test.ts#asks for a vault change in Safe mode, and YOLO or a per-tool Allow skips the question`, `test/e2e/specs/settings-ui.e2e.ts#removes the working-directory section and still saves approval controls`, `test/e2e/specs/auto-mode.e2e.ts#a change the check is sure of runs with no card, and its step says so` |
| APPR-14 | After the update, everything a stored "Deny before mutating tools" refused is still refused: each change tool and each MCP server shows Deny in its own row, and you change it there. | agreed 2026-12-11 | `test/unit/settings/global-approval-policy.test.ts#refuses the same calls as before, in Safe and YOLO, for vault and MCP tools`, `test/unit/settings/global-approval-policy.test.ts#sets every change tool without a row to Deny and keeps the rows the user set`, `test/e2e/specs/settings-migration.e2e.ts#turns a stored global deny into Deny rows that the settings show` |
| APPR-15 | With Scripts on, a script that changes the vault shows one card with every change before the first change. Allow makes them, Deny changes nothing. If a tool asks before the run, one card lists the tools first. | agreed 2027-01-01 | `test/unit/agent/script-changes.test.ts#shows every change on one card before the first change, and makes them after Allow`, `test/unit/agent/script-changes.test.ts#Deny changes nothing, and the reason reaches the model`, `test/unit/codemode/run-script-tool.test.ts#shows one card when a declared tool asks, and grants only the tools that asked`, `test/unit/codemode/run-script-tool.test.ts#does not run a declined script`, `test/ui/approval-card-script.test.ts#shows the summary, the vault line, one row per tool with its risk, and the source folded` |
| APPR-16 | A script cannot call a tool that it did not name, and cannot read a private note. It changes the vault only through the listed changes. An MCP tool can do more, if its server can reach the vault folder, and the card says so. | agreed 2027-01-01 | `test/unit/agent/script-changes.test.ts#a program that fails after planned changes changes nothing, asks nothing, and says so`, `test/unit/agent/script-changes.test.ts#refuses what the direct tool refuses, while the script runs`, `test/unit/codemode/scriptable-tools.test.ts#limits the vault promise to the built-in tools when the script uses an MCP tool`, `test/unit/codemode/host-calls.test.ts#blocks a private path with the controller's reason and no content`, `test/unit/codemode/host-calls.test.ts#never runs a tool the script did not declare (I-3)`, `test/unit/codemode/scriptable-tools.test.ts#matches the interaction matrix for every built-in tool` |
| APPR-17 | With Auto mode on, a change that I clearly asked for runs with no card, and its step says "Allowed by Auto". If Auto is not sure, or cannot check, I get the card, and it says why. | agreed 2026-12-23 | `test/e2e/specs/auto-mode.e2e.ts#a change the check is sure of runs with no card, and its step says so`, `test/e2e/specs/auto-mode.e2e.ts#a change it is not sure of waits on a card that says why`, `test/ui/auto-mode.test.ts#shows normal cards when the check fails, with one notice after three` |
| APPR-18 | In Auto, what I set wins: a tool set to Ask always shows its card, Deny blocks, Allow runs, and a recursive delete asks. | agreed 2026-12-23 | `test/e2e/specs/auto-mode.e2e.ts#a tool set to Ask shows its card with no check`, `test/unit/agent/auto-gate.test.ts#what the user set wins with no check, and a recursive delete asks` |
| APPR-19 | The first switch to Auto tells me what is sent and to whom. The text of notes the agent read is not sent. | agreed 2026-12-23 | `test/e2e/specs/auto-mode.e2e.ts#the first switch says what Auto sends, and then the control shows Auto`, `test/unit/agent/auto-mode.test.ts#keeps note text, earlier edits, search lines and MCP results out` |
| APPR-20 | A property change that would change nothing shows no approval card. | draft | `test/unit/agent/tool-precheck.test.ts#set_properties with the values the note has already shows no card and says so; any real change asks` |
| APPR-21 | In Auto, a message that I send or queue while Auto checks a change brings the card for that change, and the card says so. | draft | `test/ui/auto-mode.test.ts#shows the card for a message sent with Enter and for one queued with the button`, `test/unit/agent/auto-judge.test.ts#leaves the card when the user wrote during the check`, `test/unit/agent/auto-judge.test.ts#leaves the card when the user-input revision bumps while the check runs, even if queued stays empty` |
| APPR-22 | In Auto, a change to a note that the agent made in this chat counts as a change to the agent's own text, and Auto sees which text goes away. After I change that note, it counts as mine. | draft | `test/unit/agent/auto-effect.test.ts#says so, and names the text that a new version drops`, `test/unit/agent/auto-effect.test.ts#stops at the first change from outside, also when a later call kept that change` |

## Sub-features

- Inline approval card for a mutating tool call, in the transcript below the
  turn's activity line: Allow, Allow <tool> in this chat, and Deny (two-step, with an
  optional reason and a **Cancel** button back to the open card). Enter allows,
  Esc starts the deny. The ApprovalModal is gone.
- Switching to YOLO asks once to confirm, with a **Don't ask again** checkbox;
  the preference is stored, and the mode itself stays runtime-only.
- Diff, rename, delete, and skill-body previews.
- No global policy (ADR 0017): Safe asks before a change, YOLO does not; a
  per-tool or MCP server row wins over the mode.
- Per-tool overrides.
- Modes: Safe and YOLO, and Auto with the experiment `auto-mode` (ADR 0020).
- In-chat mode toggle.
- Background-tab approval: the card waits in its tab, the tab gets the orange
  needs-you dot and "needs approval" in its aria-label, and a notice fires.
- A subagent child never prompts: an `ask` decision becomes a denial the child
  can read, and dispatch is not gated on its role's allowlist.
- Scripts (experiment `codemode`): the vault changes of a `run_script` run
  show on one card after the program ended, before the first change. A second
  card, before the run, lists the declared tools when one of them asks; each
  inner call passes the same gate with the run grant.
  An inner call can never ask: an `ask` becomes a denial the script reads.
- Auto mode (experiment `auto-mode`): a decision model checks a call that would ask
  and that no row covers. The mode control is then a button with a menu.

## How to get to it (user view)

- A tool that needs approval shows the card in the turn automatically. It takes
  focus unless the composer has text. The composer's Stop resolves it as stopped.
- Open Settings and select Agentic Chat, then open the **Agent** tab and find **Approval gates** for
  gates and per-tool overrides.
- Composer toolbar: click the Safe/YOLO toggle; the first switch to YOLO asks
  to confirm. With Auto mode on (Settings, **Agent**, **Experimental**) the click
  opens a menu; the first switch to Auto asks to confirm too.

## Driving it with the probe harness

```ts
await sendPrompt("scripted write");
await allowApproval(); // test/e2e/support/chat.ts
```

- Pending card: `PENDING_APPROVAL` (`[data-ac="approval"]:not(.is-resolved)`).
  A resolved card stays as a one-line record with `data-ac-state` =
  `allowed|always|denied|stopped`.
- Deny is two-step: `[data-ac="approval-deny"]`, then the same button reads
  "Confirm deny". `denyApproval()` and `alwaysAllowApproval()` do it.
- Settings: use `openAgenticChatSettings()`, `selectSettingsTab("Agent")`,
  `setSettingSelect("Write file", "ask")`.
- Background tab: start the turn on tab 1, switch to tab 2 before the approval
  resolves, then assert `[data-ac="tab"]` `data-ac-state="needs-you"`.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| Approval card opens inline before a write (no modal) | `src/ui/approval-card.ts#ApprovalCard` | `test/e2e/specs/activity-line.e2e.ts#renders an approval as an inline card below the activity line, never a modal` | `covered` |
| A settled approval leaves; its step row says `Allowed by you` / `Denied by you` | `src/ui/transcript-view.ts#recordApproval`; `src/ui/activity-line.ts#recordApproval` | `test/e2e/specs/chat-timeline.e2e.ts#U4 #4: an approval waits below the block, then becomes a line on its row` | `covered` |
| A private path is blocked before the approval card (no card, no checkpoint, honest reason) | `src/vault/private-rules.ts#privateCallMessage` | `test/ui/private-content.test.ts#a write to a private path is blocked before the approval card: no card, no checkpoint, an honest reason` | `partial` |
| Private rules: path glob or name, #tag, property=value | `src/vault/private-rules.ts#createPrivateMatcher` | `test/unit/vault-tools/private-rules.test.ts#hides by path glob, nested tag, property value, and property key` (unit only) | `partial` |
| A private active note shows a lock chip and is never sent | `src/ui/context-chip-renderer.ts#renderPrivateNoteChip` | `test/ui/private-content.test.ts#a private active note shows a lock chip and nothing of it is sent` | `partial` |
| A call that cannot work (missing delete target, non-empty folder, rename onto a file, write onto a folder, an edit that applies nothing) shows no card and one failed row with the reason, never "Blocked by your settings" | `src/tools/vault/write-tools.ts#precheck` | `test/e2e/specs/approval-deterministic.e2e.ts#a delete of a note that is not there shows no approval card, only the failure (precheck)` (e2e for the missing delete; the other cases in `test/unit/agent/tool-precheck.test.ts`) | `partial` |
| Stop resolves a pending approval as stopped | `src/ui/approval-card.ts#stop` | `test/e2e/specs/approval-deterministic.e2e.ts#resolves the approval card as stopped when the user stops the turn` | `covered` |
| A folder delete preview counts indexed and hidden disk children, previews an unindexed dot-folder, and fails closed when listing fails | `src/vault/delete-guard.ts#inspectDeleteScope`; `src/ui/approval-card.ts#renderPreviewBody` | `test/ui/approval-card.test.ts#previews a recursive folder delete with the item count and recursive flag`; `test/ui/approval-card.test.ts#previews an unindexed dot-folder delete with its disk item count`; `test/ui/approval-card.test.ts#fails closed in the folder delete preview when the disk listing fails`; `test/e2e/specs/approval-deterministic.e2e.ts#previews an unindexed dot-folder delete with its disk item count` | `covered` |
| Allow applies the change | `src/ui/approval-card.ts#render` | `test/e2e/specs/approval-deterministic.e2e.ts#asks before a scripted edit and undo restores the prior text` | `covered` |
| Deny is two-step and blocks the change | `src/ui/approval-card.ts#armDeny` | `test/e2e/specs/approval-deterministic.e2e.ts#continues after a denied scripted write without creating the note` | `covered` |
| Enter allows, Esc starts the deny | `src/ui/approval-card.ts#onKey` | `test/e2e/scenarios/approval-cards.scenario.ts#APPR-keyboard-enter-esc` | `covered` |
| Deny reason box has a Cancel button on touch | `src/ui/approval-card.ts#render` | `test/ui/approval-card.test.ts#the deny reason box has a Cancel button that disarms without denying`; `test/e2e/specs/mobile-viewport.e2e.ts#keeps the approval card visible and touchable at phone width` | `covered` |
| Diff preview before an edit | `src/ui/approval-card.ts#renderPreview` | `test/e2e/specs/approval-deterministic.e2e.ts#asks before a scripted edit and undo restores the prior text` | `covered` |
| Allow in this chat stops asking in this chat only, never in settings | `src/agent/approval-policy.ts#chatGrantCovers` | `test/e2e/specs/approval-deterministic.e2e.ts#Allow in this chat stops asking in this chat only, and never writes settings (A5)` | `covered` |
| Approval audit records Allow once vs Allow in this chat | `src/agent/action-audit-log.ts#buildApprovalAuditEvent` | `test/unit/vault-tools/tool-call-controller.test.ts#records remember on the user's approval decision, so a log can tell the two apart` (unit only) | `partial` |
| A subagent child never prompts; an ask becomes a denial | `src/agent/decide.ts#cannotAskReason` | `test/unit/vault-tools/tool-call-controller.test.ts#denies a child call that would ask, without an approval card` (unit only) | `partial` |
| Every built-in tool has a per-tool row with its real default label | `src/settings-tab-agent.ts#perToolApprovalRows` | `test/unit/settings/settings-definitions.test.ts#keys every per-tool approval row by a real catalog tool and shows its real default`; `test/e2e/specs/settings-ui.e2e.ts#shows one approval row per tool with the real default label` | `covered` |
| A stored global policy becomes rows on load (deny) or asks with a one-time notice (allow) | `src/settings-schema.ts#RETIRED_SETTINGS` | `test/unit/settings/global-approval-policy.test.ts`; `test/e2e/specs/settings-migration.e2e.ts#asks again after a stored global allow, and says once how to allow a tool on purpose` | `covered` |
| Per-tool override through settings | `src/settings-tab-agent.ts#approvalDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#removes the working-directory section and still saves approval controls` | `covered` |
| A denied tool is hidden from the model (main agent, search_tools, subagent children) and the prompt names it as turned off; the gate stays the backstop | `src/agent/approval-policy.ts#isToolDenied`; `src/agent/runtime-resources.ts#buildAgentParentTools` | `test/unit/agent/tool-visibility.test.ts#the tool list and the gate agree on deny`; `test/unit/agent/runtime-resource-state.test.ts#hides a denied deferred tool from the prompt catalog, search_tools, and a direct call`; `test/unit/agent/agent-replay.test.ts#hides a denied tool from the model, says so in the prompt, and persists a stray call`; `test/e2e/scenarios/approval.scenario.ts#APPR-denied-tool-hidden` | `covered` |
| Per-tool deny flips to allow | `src/settings-tab-agent.ts#approvalDefinitions` | `test/unit/agent/approval.test.ts#honors explicit per-tool overrides for either direction` (policy only; the recorded probe was deleted in #393 T23) | `partial` |
| Working directories and `/add-dir` are gone | `src/ui/commands.ts#SLASH_COMMANDS` | `test/unit/agent/commands.test.ts` (unit) plus `/help` absence in `test/e2e/specs/smoke.e2e.ts#routes /help, /init, and /compact locally without a model call` | `covered` |
| Safe asks before mutating tools | `src/agent/tool-call-controller.ts#beforeToolCall` | `test/e2e/specs/approval-deterministic.e2e.ts#asks before a scripted write and undo removes the created note` | `covered` |
| Safe/YOLO toggle | `src/ui/mode-control.ts#syncModeControl`; `src/ui/chat-layout.ts#buildLayout` | `test/ui/chat-view-states.test.ts#the mode toggle flips Safe <-> YOLO when idle and refuses while streaming`; `test/unit/chat-ui/chat-view-mode-toggle.test.ts#disables the toggle while a tab has a turn in flight before streaming (A05-M1)`; `test/e2e/specs/mobile-viewport.e2e.ts#keeps the mode readable when the label is hidden: the icon changes` | `covered` |
| Switching to YOLO asks once; Cancel stays Safe; Don't ask again is remembered | `src/ui/chat-view.ts#toggleMode`; `src/ui/confirm-modal.ts#confirmWithOption` | `test/ui/chat-view-states.test.ts#switching to YOLO asks first, Cancel keeps Safe, and Don't ask again stops asking`; `test/e2e/specs/mobile-viewport.e2e.ts#keeps the mode readable when the label is hidden: the icon changes` | `covered` |
| Phone approval settle does not focus the composer (no keyboard pop) | `src/ui/chat-view.ts#confirmToolCallForTab` | `test/ui/mobile-touch-controls.test.ts#does not focus the composer and open the keyboard after Allow on a phone`; `test/e2e/specs/mobile-viewport.e2e.ts#keeps the approval card visible and touchable at phone width` | `covered` |
| An approval does not open the activity block | `src/ui/activity-line.ts#setNeedsYou` | `test/e2e/specs/activity-line.e2e.ts#renders an approval as an inline card below the activity line, never a modal`; `test/ui/chat-view-states.test.ts#streaming -> approval pending -> Allow -> idle: the inline card blocks the tool until allowed` | `covered` |
| `/plan` and the Plan badge are gone | `src/ui/chat-view.ts#buildLayout` | `test/e2e/specs/smoke.e2e.ts#renders a scripted turn, answers /plan locally, runs /skill, and Stop clears a running turn` | `covered` |
| Invalid mode transition is blocked | `src/ui/chat-view.ts#setMode` | `test/unit/agent/hunt-a05-m1-turn-start.test.ts#refuses a Safe -> YOLO flip while a turn is in flight but not yet streaming`; `test/unit/plugins-skills/plugin-mode-broadcast.test.ts#refuses a mode change while any view has a turn preparing before streaming (A05-M1)`; `test/ui/chat-view-states.test.ts#the mode toggle flips Safe <-> YOLO when idle and refuses while streaming` (happy-dom) | `covered` |
| Background-tab approval waits in its tab (orange dot) | `src/ui/chat-view.ts#confirmToolCallForTab` | `test/e2e/specs/multi-tab-approval.e2e.ts#keeps a background tab's approval in that tab with an orange dot (no auto-switch)` | `covered` |
| Closing a tab settles its pending approval | `src/ui/chat-tabs.ts#closeTab` | `test/e2e/specs/multi-tab-approval.e2e.ts#settles the pending card and drops the dot when the background tab is closed` | `covered` |
| Tall approval card keeps Allow and Deny on screen (U7 #3) | `src/ui/approval-card.ts#ApprovalCard` | `test/e2e/specs/mobile-viewport.e2e.ts#keeps Allow and Deny on screen for a tall approval card (U7 #3)` (tall write card in a browser) | `partial` |
| Approval card at phone width | `src/ui/approval-card.ts#ApprovalCard` | `test/e2e/specs/mobile-viewport.e2e.ts#keeps the approval card visible and touchable at phone width` | `covered` |
| Approved delete really leaves the vault (system trash that does nothing falls back to `.trash`) | `src/tools/vault/adapter-trash.ts#trashVaultEntry` | `test/e2e/specs/trash-fallback.e2e.ts#the note is gone from the vault when the tool says it moved it to trash` | `covered` |
| A path that is not allowed fails before any card, with the path error | `src/vault/path.ts#disallowedToolPath` | `test/e2e/specs/approval-deterministic.e2e.ts#refuses a path outside the vault before any card, and the model gets the real error (A4, A13)` | `covered` |
| A denied or stopped call is not counted as failed | `src/ui/activity-line.ts#endStep` | `test/e2e/specs/approval-deterministic.e2e.ts#continues after a denied scripted write without creating the note`; `test/ui/denied-and-stopped-calls.test.ts#does not count a call a per-tool Deny blocked as failed, and says why`; `test/ui/denied-and-stopped-calls.test.ts#does not count a stopped call as failed` | `covered` |
| Script changes card after the program, before the first change (experiment on) | `src/codemode/run-script-tool.ts#askForChanges`; `src/ui/script-changes-card.ts#renderScriptChanges` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-changes-card`; `test/ui/approval-card-script-changes.test.ts` | `covered` |
| MCP calls that change something, on the script changes card (experiment on) | `src/codemode/host-calls.ts#HostCalls`; `src/ui/script-changes-card.ts#renderScriptChanges` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-mcp-change`; `test/unit/agent/script-changes.test.ts` | `covered` |
| Script card before a `run_script` run (experiment on) | `src/codemode/run-script-tool.ts#createRunScriptTool`; `src/ui/approval-card-parts.ts#renderScriptApproval` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-card-allow`; `test/e2e/scenarios/codemode.scenario.ts#CODE-card-deny`; `test/unit/codemode/run-script-tool.test.ts` | `covered` |
| Script card in YOLO: none for an MCP tool, one for a tool row that says Ask | `src/agent/decide.ts#decideDeclaredTool` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-yolo-mcp-script`; `test/e2e/scenarios/codemode.scenario.ts#CODE-yolo-ask-row`; `test/unit/agent/decide.test.ts` | `covered` |
| Inner script calls pass the gate (private path, undeclared tool, cannot ask) | `src/codemode/host-calls.ts#HostCalls`; `src/agent/decide.ts#decideToolCall` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/codemode.scenario.ts#CODE-private-blocked`; `test/e2e/scenarios/codemode.scenario.ts#CODE-undeclared-call`; `test/unit/codemode/host-calls.test.ts` | `covered` |
| Auto mode: menu, first-switch dialog, allowed step, card with a reason (experiment on) | `src/ui/mode-control.ts#switchMode`; `src/agent/auto-check.ts#createAutoCheck` | `test/e2e/specs/auto-mode.e2e.ts#a change the check is sure of runs with no card, and its step says so`; `test/e2e/specs/auto-mode.e2e.ts#a change it is not sure of waits on a card that says why`; `test/e2e/specs/mobile-viewport.e2e.ts#fits the Auto mode menu and its dialog on a phone (#598)` | `covered` |
| Auto mode: a message during a check, and a note that the agent made in this chat | `src/agent/auto-judge.ts#createAutoJudge`; `src/agent/auto-effect.ts#callEffect` | `test/e2e/specs/scenarios.e2e.ts#acceptance scenarios`; `test/e2e/scenarios/auto-mode.scenario.ts#AUTO-message-during-check`; `test/e2e/scenarios/auto-mode.scenario.ts#AUTO-own-note`; `test/unit/agent/auto-effect.test.ts` | `covered` |
| Auto mode off: the Safe/YOLO switch is the same, and Auto ends with its experiment | `src/ui/mode-control.ts#syncModeControl`; `src/runtime-mode.ts#settingsChanged` | `test/ui/auto-mode.test.ts#is the same Safe/YOLO switch while the experiment is off`; `test/e2e/specs/auto-mode.e2e.ts#turning the experiment off takes the chat back to Safe and to the switch` | `covered` |

## Gotchas

- Deny needs two clicks: the first enables the reason field, the second
  confirms.
- `deny` overrides `allow` at every layer. A per-tool deny overrides the global
  policy. "Allow in this chat" lives in the tab's tool gate, not in `perTool`.
- "Allow in this chat" is offered for every tool that has a per-tool row,
  including `download_file`. It lasts for the chat; a switch to Safe clears it.
  A call that asks each time (a recursive delete, a subagent on a named
  profile) has no such button.
  A remembered deny is not offered from the card; set it in settings.
- The plugin refuses mode changes while any tab has a turn preparing or running, or a background subagent still runs.
- A background approval does not take focus or switch tabs. The card waits in
  its tab and shows when the user switches there.
- A card that settles after the user clicked into another pane does not pull
  focus back to the composer (`test/ui/chat-view-states.test.ts`).
- Closing the tab settles its pending card as stopped.
- WebDriver `clearValue` blurs; type into the deny reason with `browser.keys`.
