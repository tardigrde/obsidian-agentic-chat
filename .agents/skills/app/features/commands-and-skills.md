# Commands and skills

## Claims

Plain promises to a user (agreed on the date in the Status column; `draft` until the owner agrees; see [README](./README.md#claims)).

| ID | Claim | Status | Tests |
|---|---|---|---|
| CMD-1 | Typing `/` in the composer opens a command menu above the input card. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#renders the /sta autocomplete menu above the input card, fully visible` |
| CMD-2 | `/help` lists the commands and answers without a model call. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#routes /help, /init, and /compact locally without a model call` |
| CMD-3 | `/compact` summarizes older turns in a card below the last kept turn. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#shows the compaction summary inside the Compact card below the kept turn` |
| CMD-4 | A slash word that is not a command or skill shows a hint and is not sent to the model. | agreed 2026-12-04 | `test/e2e/specs/slash-unknown-command.e2e.ts#shows a hint for an unknown command and does not send it to the model` |
| CMD-5 | `/skill <name>` shows a Skill block that names the skill, then runs it. | agreed 2026-12-04 | `test/e2e/specs/smoke.e2e.ts#renders a scripted turn, answers /plan locally, runs /skill, and Stop clears a running turn` |
| CMD-6 | Text after a skill name fills the skill's `$1` and `$ARGUMENTS` placeholders. | agreed 2026-12-04 | `test/unit/plugins-skills/skills.test.ts#substitutes $ARGUMENTS/$1 placeholders from the arg string` |
| CMD-7 | A skill cannot read a file outside its own folder. | agreed 2026-12-04 | `test/unit/plugins-skills/skill-tool.test.ts#refuses a path that escapes the skill folder` |
| CMD-8 | Creating a skill with an existing name asks before it replaces the package. | agreed 2026-12-04 | `test/e2e/specs/overwrite-confirm.e2e.ts#shows the overwrite confirm modal` |
| CMD-9 | Built-in skills work with no file in the vault. | agreed 2026-12-04 | `test/unit/plugins-skills/builtin-skills.test.ts#ships every built-in skill as a built-in file, not a vault path`, `test/unit/plugins-skills/plugins-service-import.test.ts#the plugin never writes a builtins package to the vault` |
| CMD-11 | Settings > Advanced > Agent plugins shows the built-in skills as a `builtins` row; turning it off removes them from the agent. | agreed 2026-12-07 | `test/e2e/specs/settings-ui.e2e.ts#shows the built-in skills as a builtins plugin row that turns them off (#498)`, `test/unit/agent/runtime-resources.test.ts#turning the builtins package off removes the built-in skills and keeps plugin skills` |
| CMD-12 | With the `skill` tool set to Deny, the agent gets no skill list. | agreed 2026-12-07 | `test/unit/agent/runtime-resources.test.ts#drops the skill list from the prompt when the skill tool is denied (#498)` |
| CMD-10 | `/compact` rewrites the chat history, so the inference provider cache is lost. | agreed 2026-12-04 | `test/unit/session/session-jsonl.test.ts#builds [summary, ...kept, ...later] from the latest compaction entry` |
| CMD-13 | `/compact` and automatic compaction change only what the model sees; every message stays in the chat, also after a reload. | agreed 2026-12-21 | `test/ui/compaction-view.test.ts#keeps the full history, card, cut line, and Markdown summary after /compact and after reload` |
| CMD-14 | `/export` saves the chat as a Markdown note. A subagent report shows once, under its own heading, not as your message, with no internal tags. | agreed 2026-12-22 | `test/unit/session/session-export.test.ts#renders a short subagent report once under its own heading, without tags or model trailers`, `test/ui/export-command.test.ts#/export writes the full text of a long subagent report, not its saved start` |
| CMD-15 | `/export json` saves the chat's transcript as a `.jsonl` file in the same folder, on desktop and phone. | agreed 2026-12-22 | `test/ui/export-command.test.ts#/export json writes the session file as it is on disk, and every line parses`, `test/e2e/specs/slash-unknown-command.e2e.ts#/export json saves the chat's transcript as a .jsonl file in the vault` |
| CMD-16 | When something is broken (an MCP server, a missing key, a plugin), the agent can check the state of Agentic Chat itself and tell you the fix. | agreed 2026-12-24 | `test/unit/agent/diagnostics-tool.test.ts#tells the model what is broken and the fix, asks nobody, and saves no report` |
| CMD-17 | The agent's own check asks for no approval by default and changes nothing in your vault or settings; the chat shows only the normal tool line. | agreed 2026-12-24 | `test/unit/agent/diagnostics-tool.test.ts#only reads: no settings save, no reload of plugins or servers`, `test/unit/agent/diagnostics-tool.test.ts#is not in the default tool list: the prompt names it, search_tools loads it` |
| CMD-18 | What the agent sees in that check holds no API key, token, or password, and no path of an ignored note. One exception: a name that you or an MCP server chose (a server, a tool, a profile, a model) is shown as it is, with three limits. A name that is itself a path you ignore is hidden. A saved key in a name is cut out, and so is a run of 8 or more characters with a digit that the name shares with a saved key or with a server's headers or address (not its host), so a harmless word can go too. A name ends at the host of a web address in it, when the address has `//` or has nothing between `https:` and the host. The check knows the key or path as you typed it, percent-encoded, or with its accents stored in another form. It does not know any other disguise (for example fullwidth letters, HTML codes, invisible characters, or base64). | agreed 2026-12-25 | `test/unit/agent/doctor-for-model.test.ts#holds no secret: not a stored one, not one in a URL, not one with a known shape`, `test/unit/agent/doctor-for-model.test.ts#sends no error text of a server: a key or an ignored note in it can have any spelling`, `test/unit/agent/doctor-for-model.test.ts#names no ignored path: not as a tool, a server, a sign-in scope, a profile, or a leftover folder`, `test/unit/agent/doctor-for-model.test.ts#cuts what a name shares with a package file or a server address, and keeps a short or plain word`, `test/unit/agent/doctor-for-model.test.ts#keeps only the host of an address that a server has as its name`, `test/unit/agent/doctor-for-model.test.ts#lists no enabled MCP tool: the model has its own tool list`, `test/unit/settings/settings-secrets.test.ts#lists the value of every secret slot in the settings` |
| CMD-19 | The agent sees the same problems and fixes as `/doctor`, except the error of your last message and the full error text of a server (it gets the kind of failure and the status code), and also the names of the MCP tools your filter hides. | agreed 2026-12-24 | `test/unit/agent/doctor-for-model.test.ts#holds every problem and every fix that /doctor shows the user`, `test/unit/agent/doctor-for-model.test.ts#names the MCP tools a filter hides`, `test/unit/agent/diagnostics-tool.test.ts#holds no error of an earlier run: it can quote a key that the settings no longer hold` |
| CMD-20 | `/doctor` names the right fix after a spend cap stop (raise that cap), and says when web search has no API key. | draft | `test/unit/agent/doctor-report.test.ts#says what to do after a spend cap stop: raise that cap, not switch the model`, `test/unit/agent/doctor-web-search.test.ts#names the missing key of the chosen search service` |
| CMD-21 | In the `/export` note, each answer is one section, with text and steps in the order they happened. Each step names its note, search or script. | draft | `test/unit/session/session-export.test.ts#writes one Assistant section per turn, in the order things happened, and each step names its target` |
| CMD-22 | `/undo` of a rename gives every linked note its exact old text back, also when two notes share a name. A note you changed since keeps your text, and the answer names it. | draft | `test/e2e/specs/undo-rename-links.e2e.ts#restores an edit and a rename when two notes share the name`, `test/e2e/specs/undo-rename-links.e2e.ts#keeps the text that the user typed in a linked note after the rename, and says so` |
| CMD-23 | `/undo` removes a file the agent downloaded, unless the file changed since. | draft | `test/unit/session/undo-download.test.ts#removes the file`, `test/unit/session/undo-download.test.ts#keeps a file whose bytes changed since` |
| CMD-24 | One `/undo` takes back all vault changes of one script. It keeps a note that you changed afterwards, and says so. | agreed 2027-01-01 | `test/unit/agent/script-changes.test.ts#Stop after 14 of 30 reports 14, and one /undo restores every byte`, `test/unit/agent/script-changes.test.ts#one /undo keeps a note that the user changed afterwards, and names it` |

## Sub-features

- Slash command catalog in `src/ui/commands.ts`.
- Autocomplete menu for commands, skills, and `/skill` arguments.
- Local commands that never call the model.
- Model-facing commands that inject a prompt or control the active turn.
- Skills: built-in, plugin-provided, and bare `/skill-name` invocation.
- Skill tool: `skill` (a name reads the skill; a name and a `path` read a file in it; the old `action` argument still works; always loaded). There is
  no model-facing skill writer; skills are created in the New skill wizard.
- The New skill wizard on the Advanced settings tab (Agent plugins).
- Built-in skills served from code (no vault copy); a vault skill of the same name overrides.

## How to get to it (user view)

- Type `/` in the composer. The autocomplete menu opens.
- Type a full command and press Enter or click **Send**.
- Type `/skill <name> [args]`, or a bare `/<skill-name> [args]`.
- Open Settings and select Agentic Chat, then open **Advanced** and find **Agent plugins**, then click
  **New skill…**.
- The model calls skill tools on its own. They appear as tool steps.

## Driving it with the probe harness

```ts
await browser.execute((value) => {
  const textarea = document.querySelector<HTMLTextAreaElement>(".agentic-chat-input");
  const send = document.querySelector<HTMLButtonElement>(".agentic-chat-send");
  if (!textarea || !send) throw new Error("composer is not mounted");
  textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  send.click();
}, "/help");

await $(".agentic-chat-info").waitForExist();
```

- Use the send button. It takes the same `submit()` route as Enter.
- Assert the new info block text. Do not assert only that `.agentic-chat-info`
  exists.
- Skill chip: send `/skill self-knowledge probe`, then wait for a **Skill**
  summary in `.agentic-chat-info`.
- New skill: `openAgenticChatSettings()`, `selectSettingsTab("Advanced")`,
  `clickSettingButton("Import", "New skill…")`.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| `/help` | `src/ui/commands.ts#name: "help"` | `test/e2e/specs/smoke.e2e.ts#routes /help, /init, and /compact locally without a model call` | `covered` |
| `/init` | `src/ui/commands.ts#name: "init"` | `test/e2e/specs/smoke.e2e.ts#routes /help, /init, and /compact locally without a model call` | `covered` |
| `/compact` | `src/ui/commands.ts#name: "compact"` | `test/e2e/specs/smoke.e2e.ts#routes /help, /init, and /compact locally without a model call` | `covered` |
| `/memory` removed | `src/ui/commands.ts#SLASH_COMMANDS` | `test/tooling/removed-features.test.ts#does not register /memory and shows a retired hint` (unit only) | `partial` |
| `/plan` removed | `src/ui/commands.ts#SLASH_COMMANDS` | `test/e2e/specs/smoke.e2e.ts#renders a scripted turn, answers /plan locally, runs /skill, and Stop clears a running turn` | `covered` |
| `/undo` | `src/ui/commands.ts#name: "undo"` | `test/e2e/specs/approval-deterministic.e2e.ts#asks before a scripted edit and undo restores the prior text` | `covered` |
| `/undo` of a rename restores the linked notes | `src/agent/undo.ts#applyRenameUndo` | `test/e2e/specs/undo-rename-links.e2e.ts#does not rewrite a note that the rename never touched` | `covered` |
| `/undo` of a script restores all its changes | `src/agent/script-changes.ts#ScriptChanges` | `test/e2e/scenarios/codemode.scenario.ts#CODE-changes-card` | `covered` |
| `/sessions` | `src/ui/commands.ts#name: "sessions"` | `test/e2e/specs/runtime-behavior.e2e.ts#reopens, renames, and deletes persisted sessions without a model call` | `covered` |
| `/new` | `src/ui/commands.ts#name: "new"` | `test/unit/session/session-actions.test.ts#makeActions` (unit only) | `partial` |
| Alias-free command lookup | `src/ui/commands.ts#resolveCommand` | `test/unit/agent/commands.test.ts#does not resolve the removed working-directory commands or their aliases` (unit only) | `partial` |
| `/model` | `src/ui/commands.ts#name: "model"`; `src/ui/slash/profile.ts#pickProfile` | `test/e2e/specs/model-profiles.e2e.ts#switches one chat to another profile from the model pill; the other chat stays` (from the pill, the same handler) | `covered` |
| `/style` removed | `src/ui/commands.ts#SLASH_COMMANDS` | `test/tooling/removed-features.test.ts#does not register /style and shows a retired hint` (unit only) | `partial` |
| `/effort` | `src/ui/commands.ts#name: "effort"` | no committed check | `NONE` |
| `/usage` | `src/ui/commands.ts#name: "usage"` | no committed check | `NONE` |
| `/export` (`text` or `json`) | `src/ui/commands.ts#name: "export"` | `test/ui/export-command.test.ts#/export text writes a Markdown note, and /help lists the format argument`; `test/e2e/specs/slash-unknown-command.e2e.ts#/export json saves the chat's transcript as a .jsonl file in the vault` | `covered` |
| `import_pdf` tool removed | `src/tools/document-tools.ts#createDocumentTools` | `test/tooling/removed-features.test.ts#does not give the model the import_pdf alias` (unit only) | `partial` |
| `/semantic-index` removed | `src/ui/commands.ts#SLASH_COMMANDS` | `test/tooling/removed-features.test.ts#does not register /semantic-index and shows a retired hint` (unit only) | `partial` |
| `/doctor` | `src/ui/commands.ts#name: "doctor"`; `src/agent/doctor-report.ts#buildDoctorReport` | `test/ui/doctor.test.ts#shows the status first, closed sections with counts, and saves a diagnostics entry`; `test/unit/agent/doctor-report.test.ts#lists problems first, each with a fix: a failed plugin, a failing MCP server, a stale catalog`; `test/unit/agent/doctor-report.test.ts#shows what is known about the model and which source said it` | `partial` |
| `diagnostics` tool (deferred; the `/doctor` report for the model) | `src/tools/diagnostics-tool.ts#createDiagnosticsTool`; `src/agent/doctor-for-model.ts#doctorReportForModel` | `test/e2e/scenarios/mcp.scenario.ts#CMD-diagnostics-failing-mcp-server`; `test/unit/agent/diagnostics-tool.test.ts#is not in the default tool list: the prompt names it, search_tools loads it` | `covered` |
| `/add-dir` and `/dirs` removed | `src/ui/commands.ts#SLASH_COMMANDS` | `test/unit/agent/commands.test.ts` (unit) plus `/help` absence in `test/e2e/specs/smoke.e2e.ts#routes /help, /init, and /compact locally without a model call` | `covered` |
| `/agent` | `src/ui/commands.ts#name: "agent"` | `test/unit/agent/command-dispatcher.test.ts#resolves a named subagent with the trimmed task` (unit only) | `partial` |
| `/skill`, `/skill <name>` | `src/ui/commands.ts#name: "skill"` | `test/e2e/specs/smoke.e2e.ts#renders a scripted turn, answers /plan locally, runs /skill, and Stop clears a running turn` | `covered` |
| `/skill` with no name (picker) | `src/ui/slash/agents.ts#runSkill` | no committed check | `NONE` |
| Bare `/<skill-name>` | `src/ui/chat-turn.ts#dispatchPrompt` | `test/unit/agent/commands.test.ts#keeps multiline argument tails for commands such as init and compact` (parse only) | `partial` |
| Unknown `/word` shows "Unknown command", no model call | `src/ui/chat-actions.ts#showUnknownCommandHint` | `test/e2e/specs/slash-unknown-command.e2e.ts#shows a hint for an unknown command and does not send it to the model` | `covered` |
| Autocomplete menu for commands | `src/ui/composer-controller.ts#updateAutocomplete` | `test/e2e/specs/smoke.e2e.ts#renders the /sta autocomplete menu above the input card, fully visible` | `covered` |
| Autocomplete keyboard keys | `src/ui/autocomplete-menu.ts#handleKey` | `test/e2e/specs/composer-queue.e2e.ts#Enter runs the highlighted slash command; Tab only completes` (Enter and Tab; not the arrows) | `partial` |
| Built-in skills are available | `src/skills/builtin-skills.ts#builtinSkills` | `test/unit/plugins-skills/builtin-skills.test.ts#builtinSkills` (catalog only) | `partial` |
| Plugin skills load with built-ins | `src/agent/runtime-resources.ts#loadAgentRuntimeResources` | `test/unit/agent/runtime-resources.test.ts#composes the system prompt from a loaded resource snapshot` (unit only) | `partial` |
| `skill` tool, action `read` | `src/tools/skill-tool.ts#createSkillTool` | `test/unit/plugins-skills/skill-tool.test.ts#skill tool: action read` (unit only) | `partial` |
| `skill` tool, action `read_file` | `src/tools/skill-tool.ts#readSkillFile` | `test/unit/plugins-skills/skill-tool.test.ts#skill tool: action read_file` (unit only) | `partial` |
| Retired `read_skill`, `read_skill_file`, `load_skill`, `unload_skill` tools | `src/agent/runtime-resources.ts#buildAgentParentTools` | `test/tooling/removed-features.test.ts#feature cut 2026-11: tool consolidation` (unit only) | `partial` |
| `create_skill` removed | `src/ui/new-skill-modal.ts#onOpen` | `test/ui/chat-render.test.ts#renders an old session's removed create_skill call with the generic tool name`; `test/unit/settings/settings-definitions.test.ts#keys every per-tool approval row by a real catalog tool and shows its real default` | `partial` |
| New skill modal | `src/ui/new-skill-modal.ts#onOpen` | `test/e2e/specs/overwrite-confirm.e2e.ts#shows the overwrite confirm modal`; `test/e2e/specs/overwrite-confirm.e2e.ts#refuses a description over the 1024-character limit and keeps the modal open`; `test/e2e/specs/overwrite-confirm.e2e.ts#closes the New skill window when the plugin is turned off` | `partial` |
| Built-in skills served from code, never copied to the vault | `src/skills/builtin-skills.ts#builtinSkills` | `test/unit/plugins-skills/plugins-service-import.test.ts#the plugin never writes a builtins package to the vault` (unit only) | `partial` |
| Retired standalone inspect tools (`ls`, `search`, `find`, `grep`, `get_active_note`, `get_backlinks`, `get_links`, `local_graph`, `get_properties`) | `src/tools/tool-contracts.ts#BUILTIN_TOOL_NAMES` | `test/unit/vault-tools/tool-contracts.test.ts#drives tool registration order; the old standalone inspect tools are gone` (unit only) | `partial` |
| Slash menu: Enter or tap runs, Tab completes | `src/ui/autocomplete.ts#runsOnChoose` | `test/e2e/specs/composer-queue.e2e.ts#Enter runs the highlighted slash command; Tab only completes` | `covered` |

## Gotchas

- Composer delivery is not a slash command. Enter sends or steers, Shift+Enter
  adds a newline, Queue holds messages, and Stop then send replaces the turn.
- A built-in command wins over a skill with the same name. Use `/skill <name>`
  to reach the shadowed skill.
- Local commands must not hit the network. Assert both the info block and the
  absence of a model call.
- `/init` keeps the full command text in the transcript and clears the composer.
- `/compact` accepts tail instructions. The tail guides the summary.
- An unknown `/word` (a letter, then letters, digits, `-`, `_`, `.`) shows
  "Unknown command" and makes no model call. Text with a `/` after the first
  word, such as a path, still goes to the model.
- The New skill wizard is the only way the model/UI creates a skill package;
  there is no `create_skill` tool to remember an approval for.
- The `.agentic-chat-info` element may exist from an earlier command. Assert the
  new text.
