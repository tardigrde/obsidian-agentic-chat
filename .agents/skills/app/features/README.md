# Feature map

This directory maps every user path into Agentic Chat to its committed proof. It
is the audit index for [SKILL.md](../SKILL.md). The map has eight journey files.
Each one keeps the same six sections, in this order:

1. `## Claims`
2. `## Sub-features`
3. `## How to get to it (user view)`
4. `## Driving it with the probe harness`
5. `## Proof`
6. `## Gotchas`

## Claims

The claims are the human layer: what is true for a user, in one plain
sentence each. The rest of a journey file is the agent layer.

| ID | Claim | Status | Tests |
|---|---|---|---|
| EX-1 | (example) An API key typed in settings is never written to `data.json`. | agreed 2026-12-04 | `test/...#test title` |

- **ID:** the journey prefix and a number (`OPEN`, `TURN`, `APPR`, `SESS`,
  `CMD`, `SET`, `MCP`, `SUB`). Never reuse an ID.
- **Status:** `draft` (a proposal) or `agreed YYYY-MM-DD` (the owner said ok
  on that day).
- **Tests:** the committed tests that prove the claim, as `path#test title`, or
  `NONE` for a known gap. An agreed claim cites at least one test.
- **Agreed claims belong to the owner.** The Witness workflow fails a PR that
  adds, edits, or removes an agreed claim, deletes or renames a cited test, or
  makes one weaker (a removed assertion or expected value, a new
  `toBeDefined`/`toBeTruthy`)
  (`scripts/check-claims-guard.mjs`), unless the PR has the `claims-approved`
  label. Add that label only after the owner said ok in the conversation, and
  quote the ok in the PR body. Never edit a cited test to make a change pass.
  Limit: the guard step lives in `.github/workflows/witness.yml`, which a PR
  can edit (CODEOWNERS names it). A PR that changes that workflow needs the
  owner's eyes like any gate change.
- A bug fix starts with a claim: find the claim it breaks (or draft one), and
  write the failing test that the claim cites.
- A confirmed chaos finding is handled the same way: the claim it breaks (or a
  new draft claim) plus the test that proves the fix. The claims table is the
  ledger; there is no second list.

## Journeys

| Journey | Covers |
|---|---|
| [Open and compose](./open-and-compose.md) | Ribbon, commands, context menus, composer keys, autocomplete entry, attachments. |
| [Chat turn](./chat-turn.md) | Streaming output, reasoning, tool steps, stop, queue, composer steering, ask-user, copy/retry, prompt edit. |
| [Approval and permissions](./approval-and-permissions.md) | Approval modal, allow/deny/remember, approval policies, Safe/YOLO. |
| [Sessions and tabs](./sessions-and-tabs.md) | Tabs, new chat, history, rename, delete, export, persistence. |
| [Commands and skills](./commands-and-skills.md) | Slash command catalog, autocomplete behavior, skill loading, skill tools, New skill modal. |
| [Settings](./settings.md) | Three settings tabs (Models, Agent, Advanced), secrets, conditional fields, plugin rows. |
| [MCP and OAuth](./mcp-and-oauth.md) | MCP servers, auth modes, OAuth sign-in, tool discovery, plugin-provided MCP. |
| [Subagents and context](./subagents-and-context.md) | `/agent`, the `subagent` tool, child status and stop, context serialization and budgets. |

## Shared preconditions

- Build before you assert. `npm run verify -- app <spec>` rebuilds the e2e
  bundle. `npm run verify -- app --record <scenario>` rebuilds too.
- Use the throwaway sandbox vault that the runner creates, not `~/MyTestVault`.
- Real Obsidian settings open in a popout window on Obsidian 1.13 and later.
  Use `test/e2e/support/settings-ui.ts`; do not query the main window.
- For deterministic turns, install `window.__AGENTIC_CHAT_E2E_TURNS__` with
  `installScriptedTurns()`. The plugin reaches it through
  `createWindowE2EStreamFn` in `src/agent/e2e-stream.ts#createWindowE2EStreamFn`.
- Live turns need `AGENTIC_CHAT_API_KEY`, `AGENTIC_CHAT_BASE_URL`, and
  `AGENTIC_CHAT_MODEL`. A live spec skips without them and still exits 0. Read
  the test counts.
- This audit records references as `path#anchor`. The anchor is text that names
  the thing in that file: a function, method, or class name
  (`src/ui/slash/session.ts#exportSession`), a command id
  (`src/main.ts#open-chat`), a settings row name (`src/settings-tab-web.ts#Allowed hosts`),
  or a test title (`test/e2e/specs/smoke.e2e.ts#runs an in-pane slash command (/help)`). A move
  inside the file changes nothing. The checker rejects a missing file, an anchor
  that is no longer in the file, and any old `path:line` ref (line numbers
  drifted on every edit).

## Proof rules

- `covered`: a committed e2e, replay, probe, or real user-action check drives the
  named entry point and asserts the user-visible outcome or the vault side
  effect. A unit test alone is `partial`. A live spec that skips without keys, a
  dogfood spec, and a helper are not `covered` either.
- `partial`: the check covers a component of the path, one variant, or only a
  gated path. A unit-only or policy-only check belongs here. The table says what
  is missing.
- `NONE`: no committed check drives this user action. The source exists, but the
  proof does not.
- `unreachable`: the code path has no production caller. The table says why.

Do not treat source code as proof. Do not cite a spec for a behavior it does not
assert. A skipped live spec is not a pass. A screenshot is not a verdict. Proof
paths must exist in the repository.

## Status legend

| Status | Meaning |
|---|---|
| `covered` | Exact user action is driven and asserted by a committed user-action check. |
| `partial` | Only a unit test, a component, one variant, or a gated check exists. |
| `NONE` | No committed proof for the user action. |
| `unreachable` | No production caller, or the code path is a stub. |

## Updating this map

- Add or move a row when an entry point is added or removed.
- Keep the source reference on the line that creates the control or handles the
  action, not on an import or a type.
- Keep one journey as the single place that documents a behavior. Other
  journeys may link to it instead of repeating the proof table.
- Run `npm run check:feature-map` after any edit. It checks the six sections,
  the table shape, the status values, and that every `path#anchor` is still in its file. It
  also enumerates the command ids, slash commands, and literal settings rows in
  the source and fails when one is not named in a proof row. It runs in
  `npm run verify -- check` (and so in CI).
- A broken anchor means the symbol was renamed or moved to another file: point
  the ref at its new home (`grep -rn <anchor> src test`). Choose a specific
  anchor: a name, id, or title, not a common word.
- Merging `main` into a branch: take `main`'s `features/` directory, then run the
  check; only a renamed or moved symbol needs a hand fix.
- An entry point that must stay out of the map goes in the checker's
  `INVENTORY_ALLOWLIST` with a one-line reason.
- The checker cannot judge whether a test asserts the user action. A reviewer
  owns that judgment; a wrong `covered` is still a review finding.

## Removals

A deleted command or UI entry point needs absence proof: gone from `/help` and
the command registry, gone from the UI, docs, and this map, with no import or
route left. Use a `kind: removal` witness ([trust.md](../../../../docs/development/trust.md)).
An explore run is a lead, not a proof: it does not upgrade a row. Promote a
confirmed finding into a committed user-action check, then update the table.
