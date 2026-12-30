# Architecture: one owner per state

Status: plan items 9-12 are merged as PRs #229-#232. Update this file when
ownership moves; the remaining gaps are below.

This file names the owner of each mutable state, its invariant, and the failure
while the state is split: two writers can both pass their own tests and still
lose data when they interleave.

- **Owner**: the code allowed to change the state.
- **Invariant**: a rule the owner keeps on every path, including failure.
- **Gap**: a second writer or a missing owner.

Storage: session JSONL holds the session pointer, transcript, and compaction
audit; `data.json` holds settings; Obsidian secretStorage holds secrets; vault
folders hold installs; settings hold remembered approvals. The rest is in memory.

Dependencies point one way: `ui/` calls `AgentService`, which wires the
runtimes; the runtimes call `AgentSessionActions` for live-session changes. Only
`AgentSessionActions` calls the mutating methods of `AgentConversation`, and only
`AgentConversation` moves the pointer and rewrites the transcript. The recorders
(`session-event-recorder.ts`, `file-checkpoints.ts`, `action-audit-log.ts`) and
`agent-service.ts` append through `ObsidianSessionManager`. The `agent_end` audit
event holds `ended`, the reason a turn did not finish, and a `cost` event holds a
cost alert: a rewrite keeps both, so a Retry does not lose them.

## Layering

`npm run check:cycles` (in `verify -- check` and CI) fails on any import cycle in
`src/`. The allowlist is empty. Keep the hot edges one-way with the neutral
modules `plugin-host.ts` (the interface `ui/`, the settings tab, and slash
handlers need), `agent/action-audit-types.ts` and `agent/checkpoint-types.ts`
(the shapes the session writer persists), and `secrets/secret-ids.ts`
(secret-id constants). Fix a cycle by moving the shared type or helper, not by
adding an entry.

## Complexity budget

`npm run check:complexity` (in `verify -- check` and CI) holds three numbers
for `src/` in `config/complexity-budget.json` (#595). Each can only go down:

- **File lines.** A new file may have 500 lines; a file already over that keeps
  its own cap.
- **Module-level mutable state.** A top-level `let`/`var`, or an empty
  `new Map()`/`Set`/`WeakMap`/`WeakSet`. Keep state on an instance the caller
  owns.
- **Import edges between `src/` folders** (`ui -> agent`; files directly in
  `src/` are `(root)`). A new edge is a new dependency direction.

Over the budget fails: make the change smaller or split the file. Raising a
number needs the owner's ok in the PR. Under the budget fails too, until you
lock the gain in with `npm run check:complexity -- --tighten`, which only
lowers.

## Active session

`ObsidianSessionManager` owns `sessionFile`, the entry log, append, rewrite, and
both counters; with `SessionWriteRegistry` it also owns temp and backup
ownership across tabs. `AgentConversation` (`src/agent/conversation.ts`) owns the
live parent agent, the `SessionInfo` snapshot, and the session-local reset.
`AgentSessionActions` runs every swap, rewind, and compaction commit as one
operation of its `AgentSessionSwapQueue`.

### One staleness counter

`sessionGeneration` is the only counter. It advances on every transcript
discontinuity: swap, rewind, compaction rewrite, reload. `getActiveSessionGeneration()`
and `getBinding()` read it, and it guards every rewrite and reload through
`expectedPath` and `expectedGeneration`.

`conversationGeneration` is the generation at which the current conversation
began. `getConversationGeneration()` and `AgentService.getSessionToken()` read
it; it changes on a swap or rewind commit and guards every UI send, steer, retry,
and `/compact` audit pair. A send survives a compaction but not a swap or a
rewind. A rewind resolves with the token of the conversation it produced, so a
retry binds its resend to it.

### Swap lifecycle

A swap enqueues first, and every later send waits (`waitForLive`). A
vault-resource failure keeps the old session live and its token valid. The
commit calls `beginConversation()`, which advances both counters and stales
every older token. The swap then detaches the old agent (unsubscribe, then
abort), moves the pointer (create, load, delete, clear), activates the new
transcript, and resets session-local state. On failure it restores the previous
session, then the most recent one, then a fresh one.

Invariants:

- Only `AgentSessionActions` moves the pointer or replaces the live agent, and
  only inside its queue.
- Every rewrite carries `expectedPath` and `expectedGeneration`, so a stale
  rewrite fails before it writes.
- An append captures the active file first, so after a swap it lands in the old
  file, never the new one.
- A UI send carries the conversation token; a changed token fails with the
  shared "session changed" message.

## Turn

`AgentPromptTurnRuntime` owns `inFlight` and the idle waiters. The pi `Agent`
owns `isStreaming`. `AgentSteeringQueue` owns the steering and follow-up drain,
the undelivered text, and the stop policy.

Invariants:

- One turn at a time per service.
- Stop drains the queues before it aborts (`AgentSteeringQueue.stop`). Every
  early end (toolbar Stop, approval Stop, spend cap) uses it, so a queued message
  never drains into the next run.
- Steering re-checks the session token before it enqueues.
- A stale token never starts a turn and never appends to the new transcript.
- A turn does not run when compaction rewrote the saved session but the live
  transcript could not follow; `maybeCompact` returns that message rather than a
  service field.

## Compaction

`AgentCompactionRuntime` owns the per-session compaction passes: automatic
callers for the same session token share one in-flight pass (`A06-M4`), while
different sessions run independently. `AgentConversationCompaction` owns the two
flows: manual `/compact` with its audit pair, and automatic before a turn. The
pass captures the binding (path + generation), then summarizes without a lock.
`AgentSessionActions.commitCompaction` lands the result: guarded rewrite, install
on the live agent, reload the saved transcript if the install fails.

Invariants:

- Persist first, replace the live agent second, both in one queue operation.
- A swap, rewind, or other rewrite after the binding was captured fails the
  commit before it writes.
- A failed compaction never loses the pending prompt.
- One pass at a time per session token; a manual pass never joins an automatic one (`busy`).
- The audit end event is recorded only when the conversation token is unchanged.
- The audit start event belongs to the session that began the pass: the append
  binds that file first, so a swap during the write cannot land it in the new
  session. Pinned by `test/unit/agent/conversation-compaction.test.ts`.

## Approval

`AgentToolCallController` owns the turn-scoped stop latch (`stopTurn` /
`currentTurn`), the pending undo map, and the undo stack. `approval.ts` is the
only writer for the per-tool policy map. The inline card
(`src/ui/approval-card.ts`) owns one request in the UI.

- One card per tool request, in the transcript of the tab that asked.
- Allow, deny, and stop are three outcomes. A deny never stops the turn; only
  Stop does. Stop is an explicit `stopped` flag on `UserApprovalChoice`, so a
  deny reason that matches the stop text does not take the stop path.
- The stop latch is turn-scoped: `consumeStopRequested` is true only while
  `stopTurn === currentTurn`, and `beginTurn` clears the old turn.
- An approval is bound to its turn's abort signal. A session swap or a closed tab
  settles the card as a stopped denial; a later decision is ignored.
- Remembered choices change settings only through `setPerToolApproval`. An
  approval from session A cannot apply to session B.

Pinned by `test/unit/vault-tools/tool-call-controller.test.ts` and
`test/ui/approval-card.test.ts`.

## Chat view

`ChatView` (`src/ui/chat-view.ts`) is a thin Obsidian `ItemView` that owns the
leaf, the DOM handles, and view lifecycle. Each collaborator takes its
dependencies through a constructor interface, so none imports `chat-view.ts`.

| Owner | State | File |
|---|---|---|
| `ChatTabs` | Tabs, active index, parked drafts, tab strip | `src/ui/chat-tabs.ts` |
| `ChatComposer` | Autocomplete query, mention cache, edit target, attachments | `src/ui/composer-controller.ts` |
| `MessageQueue` | The queued messages of the tab on screen: bubbles, pencil, X, giving texts back | `src/ui/queued-messages.ts` |
| `ChatChrome` | Notifier, model pill, context ring, running state | `src/ui/chat-chrome.ts` |
| `ChatTurn` | Submit, staged context, send/steer, retry, edit-and-resend, event switch | `src/ui/chat-turn.ts` |
| `ChatActions` | Slash dispatch, shared session and model actions | `src/ui/chat-actions.ts` |

`buildLayout` (`src/ui/chat-layout.ts`) creates the DOM once and returns the
handles, keeping structure, CSS classes, and event order in one place. `onOpen`
builds the layout and the first tab, then initializes the active session;
`onClose` disposes the autocomplete timer, menu, transcript, and every tab
service. A tab switch parks the draft on the old tab, restores the new one, and
re-renders transcript, chips, and chrome.

## MCP connection and auth

`McpClientCache` (`src/mcp/tools.ts`) holds one `McpHttpClient` per server id and
reuses it, so the session id, the negotiated protocol version, and the
terminated-session retry survive across calls. A change to the URL, auth type,
header, or headers replaces the entry; only a settings probe creates a fresh
client. `McpHttpClient` (`src/mcp/client.ts`) owns `nextId`, `sessionId`,
`phaseValue` (`uninitialized`, `handshaking`, `ready`), and the protocol version.

`refreshFlights` (`src/mcp/oauth.ts`) owns the refresh, keyed by the stable
`id || url`, not object identity. Token state lives on `McpServerSettings.oauth`;
the settings owner persists it. A plugin clone writes refreshed tokens, known
tools, and a pending OAuth challenge back to `settings.plugins.mcpState`; a moved
`mcp.json` URL clears the old auth, and probe callbacks sync a changed server
before saving.

Invariants:

- One refresh per server id. Two 401 responses must not rotate the same refresh
  token twice.
- A follower copies the leader's rotated tokens.
- A caller's abort cancels only that caller, not the shared refresh or another
  caller.
- A stale `invalid_grant` must not erase tokens that a newer refresh installed.
- No dedupe by object identity. Plugin MCP servers are cloned on each runtime
  load.

Gap: the OAuth callback receiver lifecycle is separate from the settings owner.
Next: make the stable server id the single owner of token refresh and the
callback lifecycle.

## Settings

`SettingsStore` (`src/settings-store.ts`) holds the live `AgenticChatSettings`
object, serializes saves, and fans out change listeners. `src/main.ts` keeps
`plugin.settings` on the same object and supplies the persist callback
(`saveData(settingsForStorage(...))`).

Write path: call `settingsStore.update(mutator)` to mutate and save once (return
`false` to skip the save), or mutate a value and call `settingsStore.save()`.
`plugin.saveSettings()` delegates to the owner, so the injected callbacks in
`agent/` and `plugins/` use the same path. A refusing secret store makes the save
throw.

Model profiles (#673): `src/profile-settings.ts` owns reading and editing them,
the default, and which key a request gets. The three 1.x setups stay in their
flat settings keys; added ones live in `profiles`, and their keys are kept in
secret storage under ids that derive from the profile id.

Change listeners: `settingsStore.onChange` runs only after a successful save.
Mode is runtime-only: `main.ts` holds `runtimeMode` and never persists it, so
every start is Safe. `mode` is a retired settings key. `setMode` checks that no
view has a turn preparing or running, tells every view, then runs the
`onModeChange` listeners (`src/runtime-mode.ts`).

Secret slots: `SETTINGS_SECRET_SLOTS` names every top-level slot, and
`MCP_SECRET_SLOTS` names the four MCP slots once, for both user servers and
plugin-owned state. The slots are the two provider keys (`openrouterApiKey`,
`openaiCompatibleApiKey`), `web.searchApiKey`, the three `observability` fields
(`langfusePublicKey`, `langfuseSecretKey`, `authHeaderValue`), and four MCP kinds
(`authHeaderValue`, `oauth.clientSecret`, `oauth.accessToken`,
`oauth.refreshToken`). The runtime field and the legacy plaintext key are the
same dotted path, and every slot is stripped from `data.json`.

A top-level secret id is `agentic-chat-` plus the slot path in kebab case
(`web.searchApiKey` becomes `agentic-chat-web-search-api-key`); the two Langfuse
slots drop `observability-` (`agentic-chat-langfuse-public-key`,
`agentic-chat-langfuse-secret-key`). MCP ids are `agentic-chat-mcp-<id>-<kind>`.
Ids are normalized (lowercase, non-alphanumerics to `-`, long ids hashed to 64
chars).

Invariants:

- One save path. Every persisted read, write, strip, and migration uses the slot
  tables, so `data.json` and the secret keys keep their shape.
- A plaintext secret key is omitted from `data.json`, never written as `""`.
- A failed save does not notify listeners and does not broadcast the mode. One
  exception: turning the Auto experiment off ends Auto before the save, because a
  failed save does not put the setting back.
- `plugin.settings` and the owner hold the same object; a load swaps both.
- `mcp.json` owns plugin server shape; settings own client state. A refresh
  writes the changed state back through the owner.

## Plugin install

`PluginService` (`src/plugins/service.ts`) owns the catalog cache, its
invalidation listeners, the single-flight reload, the retained-backup flag, and
the one lock that orders install transactions and the recovery sweep. It
delegates to `PluginVault` (`plugin-vault.ts`, vault I/O inside the plugins
folder), `installPackage` (`import/install.ts`, stage, backup, rename),
`sweepImportStages` (`import-sweep.ts`, recovery of `.importing-*` folders),
`materialize.ts` (my-skills, legacy-skills, MCP, and scaffolded packages), and
`plugin-settings-records.ts` (plugin settings). Only `installPackage` holds
state, as vault folders. Built-in skills are bundled in code
(`src/skills/builtin-skills.ts`), not written as a package.

Reload: lock -> sweep -> release -> scan -> prune orphan settings unless a backup
is retained -> save if pruned.

Install: validate native files -> lock -> stage, back up, rename -> release ->
record source and MCP state -> save once -> invalidate.

Invariants:

- Write the manifest last in the stage. A crash before it leaves an invisible
  stage, not a broken package.
- Never delete the only package copy.
- A backup restores when the target is missing, or replaces an empty target.
- A target with a readable manifest owns its name; the backup is then removable.
- A failed rename restores the backup. The writer never removes a path outside
  the plugins folder.
- A sweep waits for an in-flight install; two installs cannot move the same
  backup. A rejected operation clears the chain for the next one.
- Reload is single-flight; a rejected reload clears the in-flight promise.
- An install saves settings once, so a changed source label persists even when
  every MCP server state already existed.

Gap: settings prune runs after the sweep and depends on the retained-backup flag.

## Source import and frontmatter

`SourceArtifactCache` (`src/retrieval/source-ingest.ts`) owns one importer's
in-memory artifacts by dedup key, the lookup of a persisted artifact from an
earlier session, and the write. `sourceDedupKeys` is the only place that derives
keys, current (SHA-256) and legacy (FNV-1a), from `${kind}:${normalized source}`
and the trimmed text. The web (`source-artifacts.ts`), PDF (`pdf-ingest.ts`), and
document (`document-ingest.ts`) importers own only extraction and their
provenance frontmatter.

`splitFrontmatter` (`src/vault/frontmatter.ts`) splits frontmatter for skills,
the plugin importer, graph tools, and retrieval. `parseFrontmatterFields` reads
the provenance block of source artifacts.

Invariants:

- A persisted artifact keeps deduping: current and legacy keys are derived the
  same way for every importer and release.
- `import_document` has one PDF path and one cache, so the same PDF imported
  twice is one artifact.

Gap: `skillNameFromDoc` (`src/plugins/import/shared.ts`) still reads `name:` with
its own regex. It strips every quote character, so moving it to the shared
splitter would change results for quoted names.

## Rules for the structural PRs

1. Move the writer into the owner. Do not add a second checker next to the old
   one.
2. Keep one staleness token. Remove the duplicate path and epoch checks only
   after the owner covers every caller.
3. State that can outlive a turn carries a turn id and a session token.
4. Every ownership move needs a witness that fails on the parent.
5. Update this file in the same PR. An owner that exists only in code is not a
   map.
