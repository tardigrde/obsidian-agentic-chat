# Settings

## Claims

Plain promises to a user (agreed on the date in the Status column; `draft` until the owner agrees; see [README](./README.md#claims)).

| ID | Claim | Status | Tests |
|---|---|---|---|
| SET-1 | Settings shows exactly three tabs: Models, Agent, and Advanced. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#shows exactly three tabs and groups the advanced sections` |
| SET-2 | An API key typed in settings is stored in Obsidian secret storage, not in data.json. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#persists provider, API key, base URL, and model through the Models tab`, `test/e2e/specs/smoke.e2e.ts#keeps a settings change after close and reopen, with the key out of data.json` |
| SET-3 | A stored secret shows as dots, never as its value. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#shows a stored secret as dots instead of an empty field`, `test/unit/settings/settings-definitions.test.ts#shows dots when a value is stored, and never puts the value in the field` |
| SET-4 | A setting change survives closing and reopening the settings window. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#keeps one changed setting per tab after close and reopen` |
| SET-5 | Each tool has its own approval row with its real default. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#shows one approval row per tool with the real default label`, `test/unit/settings/settings-definitions.test.ts#keys every per-tool approval row by a real catalog tool and shows its real default` |
| SET-6 | The plugin starts in Safe mode, and permission mode is not a saved setting. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#has no Permission mode setting row and starts in Safe`, `test/unit/plugins-skills/plugin-mode-broadcast.test.ts#starts in Safe even when an old data.json stored a mode` |
| SET-7 | An older data.json loads, keeps saved secrets, and moves plaintext secrets to secret storage. | agreed 2026-12-04 | `test/e2e/specs/settings-migration.e2e.ts#loads existing data.json, heals legacy fields, and migrates plaintext secrets`, `test/acceptance/upgrade-fixtures.test.ts#loads data.json without losing a secret or a retired-setting notice` |
| SET-8 | The settings tab stays usable at phone width. | agreed 2026-12-04 | `test/e2e/specs/mobile-viewport.e2e.ts#keeps the settings tab UI usable at phone width` |
| SET-9 | A proxy password typed in a proxy URL moves to secret storage. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#moves a proxy password typed in the Advanced tab to secret storage (#471)`, `test/unit/settings/secret-store.test.ts#never writes credentials typed in the settings UI to data.json` |
| SET-10 | The Safe, Auto or YOLO switch is not saved. It applies to every chat tab until you change it or restart Obsidian, and the plugin starts in Safe mode every time. | agreed 2026-12-23 | `test/unit/plugins-skills/plugin-mode-broadcast.test.ts#never saves a switch to YOLO: a settings save writes no mode, and the next start is Safe`, `test/unit/plugins-skills/plugin-mode-broadcast.test.ts#refreshes every open chat view and notifies listeners once on a mode change`, `test/unit/plugins-skills/plugin-mode-broadcast.test.ts#a settings save keeps Auto while its experiment is on, and never writes the mode` |
| SET-11 | A number typed in settings outside its allowed range is clamped, and a note beside the field says what was saved. | agreed 2026-12-04 | `test/e2e/specs/settings-ui.e2e.ts#says so when a typed number is out of range, and clamps the field (SET-11)`, `test/unit/settings/settings-bounded-number.test.ts#clamps a value above the max, saves it, rewrites the field and says why` |
| SET-12 | An upgrade from 1.1.0 loads `data.json` without losing a secret or a retired-setting notice. | agreed 2026-12-08 | `test/acceptance/upgrade-fixtures.test.ts#loads data.json without losing a secret or a retired-setting notice` |
| SET-13 | For an OpenAI-compatible gateway I can choose the API format (Chat Completions or Responses); pasting a `/responses` or `/chat/completions` base URL switches it, and the choice is saved. | draft | `test/e2e/specs/settings-ui.e2e.ts#shows the API format only for OpenAI-compatible, persists Responses, and a pasted endpoint switches it (#587)`; `test/unit/settings/settings.test.ts#defaults the API format to chat-completions and keeps responses (#587)` |
| SET-14 | A stored allowed-hosts or ignored-paths value the plugin cannot read is kept as stored, never widened to "every host" or "nothing hidden", and a notice at start names it. | draft | `test/e2e/specs/settings-migration.e2e.ts#keeps an allowlist it cannot read and tells the user, instead of allowing every host`; `test/unit/settings/settings-schema.test.ts#names a kept allowlist and too-long ignored paths in the load notice` |
| SET-15 | A data.json that allowed every change automatically loads as Ask, and a notice at start, once, says how to allow a tool on purpose. No other settings show this notice. | agreed 2026-12-11 | `test/unit/settings/global-approval-policy.test.ts#shows the notice once, only for a stored allow`, `test/e2e/specs/settings-migration.e2e.ts#asks again after a stored global allow, and says once how to allow a tool on purpose` |
| SET-16 | Experimental features are off by default and have their own section in the Agent tab. Turning one on shows its tool rows at once. Without a worker, the toggle is off with the reason. | agreed 2026-12-21 | `test/e2e/specs/settings-ui.e2e.ts#turns on an experiment in the Experimental section, and its tool row shows at once (#597)`, `test/ui/settings-experimental.test.ts#an experiment that cannot run here has a disabled toggle and says why, and keeps the stored value` |
| SET-17 | After the update, my existing setups appear as profiles, and my chats keep working without changes. | agreed 2026-12-22 | `test/unit/settings/profile-settings.test.ts#an old data.json shows its three setups as profiles, with the used provider as the default`, `test/unit/settings/profile-settings.test.ts#keeps the original setups in their old keys when profiles are added, so an older version still works`, `test/acceptance/release-requests.test.ts#sends the same requests as every captured release, or says why not` |
| SET-18 | I can add, rename, duplicate and delete a profile in Settings, on desktop and phone. A copy does not include the API key. | agreed 2026-12-22 | `test/e2e/specs/model-profiles.e2e.ts#adds, names, duplicates and deletes a profile in Settings; its key is only in secret storage`, `test/unit/settings/profile-settings.test.ts#are not copied to a duplicate; everything else is`, `test/e2e/specs/mobile-viewport.e2e.ts#keeps the settings tab UI usable at phone width` |
| SET-19 | In Settings exactly one profile is the default. Every new chat starts with it. Changing the default does not change existing chats. | agreed 2026-12-22 | `test/e2e/specs/model-profiles.e2e.ts#starts new chats with the default profile, and does not move the open ones`, `test/unit/settings/profile-settings.test.ts#exactly one profile is the default, and it cannot be deleted` |
| SET-20 | Changing one profile never changes another, and a key only goes to its own profile's URL. | agreed 2026-12-22 | `test/unit/settings/profile-settings.test.ts#reads and writes a custom profile through the provider keys, and leaves the starting one alone`, `test/unit/agent/model-profiles.test.ts#a chat's turns follow its profile; a switch changes server, key and model together`, `test/unit/agent/model-profiles.test.ts#a background question to a gateway carries only that gateway's key`, `test/unit/agent/model-profiles.test.ts#a profile deleted or moved during a turn gets no key for the next request of that turn` |
| SET-21 | Spend caps count all profiles together. | agreed 2026-12-22 | `test/unit/agent/agent-service-spend.test.ts#counts every profile toward the same caps (#673)` |
| SET-22 | In the Install plugin window, on a computer, “Vault folder…” and “Archive file…” open a file picker. | draft | `test/e2e/specs/settings-ui.e2e.ts#Vault folder… and Archive file… in the Install plugin modal open a file picker` |
| SET-23 | When I enter the address of another server, the saved API key is removed and a notice says so. The old key is never sent to the new server. | draft | `test/unit/settings/rw13-url-credentials-server.test.ts#changing openaiCompatibleBaseUrl to another origin clears its API key, while same origin or initial entry keeps it` |

## Sub-features

- Three visible tabs: Models, Agent, Advanced. Every former tab still has a
  home; no settings were deleted in the cut.
- Models: profiles (default, edit, add, name, duplicate, delete; #673), the edited
  profile's provider fields, global network proxy, OpenRouter privacy toggles, Ollama
  fields, OpenAI-compatible gateway fields, API keys.
- Agent: what the agent may touch and spend, in this order: ignored files,
  approval gates and per-tool overrides, spend limits (cost alert, spend cap
  per conversation, spend cap for all conversations, background notifications),
  context window (auto-compaction). Sampling, timeout, retries, system prompt,
  and the permission-mode row were removed; those are fixed defaults or runtime
  state now.
- Advanced: web access, agent plugins, MCP, observability. The subagents
  section was removed with its fixed limit.
- The plugin stores secrets in Obsidian secret storage, not in `data.json`.
- Agent: an Experimental section with one toggle per experiment (ADR 0018);
  an experiment that cannot run on the device shows a disabled toggle.

## How to get to it (user view)

- In Obsidian, open Settings and select **Agentic Chat** in the left navigation.
- Programmatically: `app.setting.open(); app.setting.openTabById("agentic-chat")`.
- The plugin does not add its own "open settings" command. Obsidian's Settings
  command opens the settings window. Then select the Agentic Chat tab.
- On Obsidian 1.13 and later, the tab opens in a popout window.
- Advanced renders its sections on one page in this order: web access, agent
  plugins, MCP, observability. Agent renders: ignored files, approval gates,
  spend limits, context window.

## Driving it with the probe harness

```ts
await openAgenticChatSettings();
await selectSettingsTab("Agent");
await setSettingSelect("Write file", "ask");
await closeAgenticChatSettings();
```

- Use `test/e2e/support/settings-ui.ts`. It tracks the main and popout handles.
- Selectors: `.setting-item.mod-navigable` (Models, Agent, Advanced),
  `.setting-page-title`, `.agentic-chat-settings-tabbody`, `.setting-item`,
  `.checkbox-container`.
- Poll the persisted plugin settings after a change. Saves are async.
- Assert secret values through `readSecret()`, never through `data.json`.
- Rows live on the **Agent** or **Advanced** tab (see the section order above).
  Select the tab once, then use `waitForSetting` for the section heading or row name.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| Settings tab opens | `src/main.ts#onload` | `test/e2e/specs/settings-ui.e2e.ts#agentic-chat settings UI` (opened by the helper via `app.setting`, not the nav) | `partial` |
| Three tabs render and switch | `src/settings.ts#sectionDefinition` | `test/e2e/specs/settings-ui.e2e.ts#shows exactly three tabs and groups the advanced sections` | `covered` |
| Advanced groups web, agent plugins, MCP, observability; Agent holds ignore list, approval, spend limits | `src/settings.ts#sectionDefinition` | `test/e2e/specs/settings-ui.e2e.ts#agentic-chat settings UI` | `covered` |
| A moved setting saves and survives close/reopen | `src/settings-tab-agent.ts#notificationDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#keeps a moved setting (cost alert) after close and reopen` | `covered` |
| Models: provider, API key, base URL, model | `src/settings-tab-models.ts#modelsDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#persists provider, API key, base URL, and model through the Models tab` | `covered` |
| Models: Default profile | `src/settings-tab-profiles.ts#row("Default profile"` | `test/e2e/specs/model-profiles.e2e.ts#starts new chats with the default profile, and does not move the open ones` | `covered` |
| Models: "Manage profiles": "Profile", Add profile, "Name" | `src/settings-tab-profiles.ts#headingRow("Manage profiles")` | `test/e2e/specs/model-profiles.e2e.ts#adds, names, duplicates and deletes a profile in Settings; its key is only in secret storage` | `covered` |
| Models: "Copy or delete": Duplicate, Delete | `src/settings-tab-profiles.ts#row("Copy or delete"` | `test/e2e/specs/model-profiles.e2e.ts#adds, names, duplicates and deletes a profile in Settings; its key is only in secret storage` | `covered` |
| Models: API format (Chat Completions / Responses); pasted endpoint switches it | `src/settings-tab-models.ts#openAICompatibleDefinitions`, `src/settings.ts#setControlValue` | `test/e2e/specs/settings-ui.e2e.ts#shows the API format only for OpenAI-compatible, persists Responses, and a pasted endpoint switches it (#587)`; `test/acceptance/provider-contract.test.ts#provider contract: Responses gateway (#587)` | `covered` |
| Secrets stay out of `data.json` | `src/settings-definition-kit.ts#secretInputDef` | `test/e2e/specs/settings-ui.e2e.ts#persists provider, API key, base URL, and model through the Models tab` | `covered` |
| A stored secret shows dots in the field, never its value | `src/settings-definition-kit.ts#secretInputDef` | `test/e2e/specs/settings-ui.e2e.ts#shows a stored secret as dots instead of an empty field`; `test/unit/settings/settings-definitions.test.ts#shows dots when a value is stored, and never puts the value in the field` | `covered` |
| Plain settings blocks align with the card rows, without double-padding nested rows | `src/settings-definition-kit.ts#block` | `test/e2e/specs/settings-ui.e2e.ts#insets plain settings blocks from the card edge on every tab` | `covered` |
| OpenRouter privacy toggles | `src/settings-tab-models.ts#openRouterDefinitions` | no committed check | `NONE` |
| Ollama server URL and model | `src/settings-tab-models.ts#ollamaDefinitions` | no committed check | `NONE` |
| Global network proxy | `src/settings-tab-models.ts#headingRow("Network proxy (all profiles, advanced)")` | no committed check | `NONE` |
| Proxy URL credentials move to secret storage; the field says they are stored | `src/settings-definition-kit.ts#proxyUrlControlDef` | `test/e2e/specs/settings-ui.e2e.ts#moves a proxy password typed in the Advanced tab to secret storage (#471)`; `test/unit/settings/secret-store.test.ts#proxy credentials in secret storage (#471)` | `covered` |
| Mode is runtime-only and starts Safe; no settings row | `src/main.ts#setMode` | `test/unit/plugins-skills/plugin-mode-broadcast.test.ts#starts in Safe even when an old data.json stored a mode`; `test/e2e/specs/settings-ui.e2e.ts#has no Permission mode setting row and starts in Safe` | `covered` |
| Agent: compaction toggle; retired sampling, timeout, retries, prompt rows | `src/settings-tab-agent.ts#agentDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#removes the turn, subagent, sampling, and prompt rows` | `covered` |
| Agent: tool budget rows removed | `src/settings-tab-agent.ts#agentDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#keeps the context window section and drops the retired tool and threshold rows` | `covered` |
| Approval gates: Per-tool overrides | `src/settings-tab-agent.ts#approvalDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#removes the working-directory section and still saves approval controls` | `covered` |
| Approval: one row per catalog tool, with the real default label | `src/settings-tab-agent.ts#perToolApprovalRows`; `src/tools/tool-catalog.ts#TOOL_CATALOG` | `test/e2e/specs/settings-ui.e2e.ts#shows one approval row per tool with the real default label`; `test/unit/settings/settings-definitions.test.ts#keys every per-tool approval row by a real catalog tool and shows its real default` | `covered` |
| Approval: working directories section removed | `src/settings-tab-agent.ts#approvalDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#removes the working-directory section and still saves approval controls` | `covered` |
| Web: enable, provider, key, allowlist; results and fetch limits are fixed | `src/settings-tab-web.ts#webDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#persists web access settings through the Advanced tab` | `covered` |
| Web: download_file saves a file; asks in Safe mode (U7 #10) | `src/tools/web-download.ts#createWebDownloadTool` | `test/unit/vault-tools/web-download.test.ts#saves the bytes into the vault, creating the folder, and points at import_document` (unit only) | `partial` |
| Web: allowed hosts | `src/settings-tab-web.ts#name: "Allowed hosts"` | `test/e2e/specs/settings-migration.e2e.ts#keeps an allowlist it cannot read and tells the user, instead of allowing every host` (load only) | `partial` |
| MCP tools: enable and add a server | `src/settings-mcp-section.ts#definitions` | `test/e2e/specs/settings-ui.e2e.ts#generates a plugin package and persists its MCP server through the Advanced tab` | `covered` |
| Observability with Langfuse | `src/settings-tab-web.ts#observabilityDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#persists observability settings through the Advanced tab` | `covered` |
| Observability: generic OTLP auth header | `src/settings-tab-web.ts#observabilityDefinitions` | `test/e2e/specs/settings-migration.e2e.ts#loads existing data.json, heals legacy fields, and migrates plaintext secrets` (migration only) | `partial` |
| Spend limits section | `src/settings-tab-agent.ts#notificationDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#keeps a moved setting (cost alert) after close and reopen` | `covered` |
| Agent plugins: Install plugin | `src/settings-tab-plugins.ts#pluginDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#generates a plugin package and persists its MCP server through the Advanced tab` | `covered` |
| Agent plugins: Import | `src/settings-tab-plugins.ts#row("Import"` | `test/e2e/specs/settings-ui.e2e.ts#installs a plugin package from an archive URL through the Install plugin modal` | `covered` |

| Recover an interrupted plugin install | `src/plugins/service.ts#sweepImportStages` | `test/unit/plugins-skills/plugins-service.test.ts#restores a backup when the target is missing before sweeping` | `partial` |
| Agent plugins: Plugins folder | `src/settings-tab-plugins.ts#row("Plugins folder"` | `test/e2e/specs/settings-ui.e2e.ts#persists plugin folder (Advanced) and ignored globs (Agent)` | `covered` |
| Agent plugins: plugin row toggle/open/remove | `src/settings-tab-plugins.ts#pluginRowDefinition` | `test/e2e/specs/settings-ui.e2e.ts#installs a plugin package from an archive URL through the Install plugin modal` (toggle stores true/false); `test/e2e/specs/mobile-viewport.e2e.ts#keeps the settings tab UI usable at phone width` (row renders only) | `partial` |
| Agent plugins: packages found without an enable record start off, one notice | `src/plugins/service.ts#notifyDefaultOff`; `src/plugins/loader.ts#loadPlugins` | `test/unit/plugins-skills/plugins-loader.test.ts#enables a plugin only when the enable map says true; a missing key is disabled`; `test/unit/plugins-skills/plugins-service.test.ts#notifies once per service instance for packages found without an enable record` (unit only) | `partial` |
| Semantic retrieval section removed | `src/settings-tabs.ts#SETTINGS_SECTION_IDS` | `test/tooling/removed-features.test.ts#has no semantic retrieval settings section` (unit only) | `partial` |
| Settings at phone width | `src/settings.ts#sectionDefinition` | `test/e2e/specs/mobile-viewport.e2e.ts#keeps the settings tab UI usable at phone width` | `covered` |
| `getSettingDefinitions()` | `src/settings.ts#getSettingDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#agentic-chat settings UI` (three named pages render) | `covered` |
| Models: Gateway preset | `src/settings-tab-models.ts#row("Gateway preset"` | no committed check | `NONE` |
| Models: Context window (tokens) | `src/settings-tab-models.ts#name: "Context window (tokens)"` | no committed check | `NONE` |
| Ignored files: Ignored paths | `src/settings-tab-ignored-files.ts#name: "Ignored paths"` | `test/e2e/specs/settings-ui.e2e.ts#persists plugin folder (Advanced) and ignored globs (Agent)` | `covered` |
| Retired settings keys drop on load (sampling, timeout, retries, prompt, thresholds, web limits, mode) | `src/settings-schema.ts#RETIRED_SETTINGS` | `test/acceptance/upgrade-fixtures.test.ts#loads data.json without losing a secret or a retired-setting notice` (unit only) | `partial` |
| Experimental section toggles an experiment | `src/settings-tab-agent.ts#experimentalDefinitions` | `test/e2e/specs/settings-ui.e2e.ts#turns on an experiment in the Experimental section, and its tool row shows at once (#597)` | `covered` |

## Gotchas

- The settings window is a popout, not a modal. Use the settings window handle
  for every DOM query.
- Redraws rebuild the tab body. Re-query elements after a redraw.
- Saves are async. Poll the plugin setting, do not sleep.
- Many rows are conditional. Ollama fields appear only for `ollama`, privacy
  toggles appear only for OpenRouter, and Web rows appear after the enable
  toggle. MCP and Observability rows appear after their enable toggles.
- Declarative pages replace the old horizontal tab bar. `selectSettingsTab("Advanced")`
  returns to the page list when needed, opens the Advanced page, and waits for its
  title; the old Web, MCP, Observability, Notifications, and Resources tab labels
  are gone.
- The plugin stores secret input values in Obsidian secret storage. `data.json`
  keeps only secret IDs.
- The plugin rows are in a dot-folder. Use **Open folder** to reveal them.
- See [Commands and skills](./commands-and-skills.md) for the **New skill…**
  button.
- There is no global approval policy (ADR 0017); a per-tool row wins over Safe/YOLO.
