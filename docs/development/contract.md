# The 1.x contract

1.x is a public contract. Agents may restructure any internal code. They may
not break what a user, their stored data, or their own setup relies on.

## What is a break

A break is a change after which something a user relied on stops working
without action from them, or now needs action from them.

Break (needs 2.0.0, or a deprecation first):

- an old `data.json`, session file, `mcp.json`, or plugin package no longer
  loads, or loses data; data a newer 1.x wrote is lost on save;
- a stored or typed name is renamed or removed: tool names (per-tool approval
  settings use them), slash commands, Obsidian command IDs (hotkeys use them),
  the view type, the protocol action, settings keys, stored setting values;
- safety gets weaker: the agent asks less than before;
- a platform or provider is dropped, or the minimum Obsidian version goes up.

Not a break: an automatic migration that loses nothing and is safe to run
twice; new settings, tools, or commands; UI layout and wording; prompts and
model behavior; defaults for new installs; any internal code.

## Deprecation

Deprecate in a minor release, remove in the next major. The old path keeps
working until then; `/doctor` lists every legacy path the current load used.

- One list: `src/deprecations.ts` (what, kind, since, replacement,
  `removeIn`). Each legacy path calls `deprecated("<id>")`.
  `test/deprecations.test.ts` checks both directions: every entry has a call,
  every call has an entry.
- Migrations are entries too. A major release removes every migration: it
  supports an upgrade only from the last release of the previous major, which
  already ran them all on load.
- A major release deletes every entry that is due, with its legacy code. The
  same test fails while a due entry is still there, so this is one PR.

## The gate

`test/contract.test.ts` compares the current names with
`test/fixtures/contract/1.x.json`:

- a name in the snapshot that is gone fails, unless an `alias` entry in
  `src/deprecations.ts` lists it (as `<group>:<name>`) and keeps it working;
- a new name fails until you record it:
  `CONTRACT_UPDATE=1 npx vitest run test/contract.test.ts`, then commit the
  snapshot;
- every stored setting value a user could pick must load unchanged.

`test/upgrade-fixtures.test.ts` loads the data each release wrote
(`test/fixtures/releases/<version>/`).
