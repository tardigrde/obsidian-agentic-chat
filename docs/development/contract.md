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
  `test/unit/settings/deprecations.test.ts` checks both directions: every entry has a call,
  every call has an entry.
- Migrations are entries too. A major release removes every migration: it
  supports an upgrade only from the last release of the previous major, which
  already ran them all on load.
- A major release deletes every entry that is due, with its legacy code. The
  same test fails while a due entry is still there, so this is one PR.

## The gate

`test/unit/settings/contract.test.ts` compares the current names with
`test/fixtures/contract/1.x.json`:

- a name in the snapshot that is gone fails, unless an `alias` entry in
  `src/deprecations.ts` lists it (as `<group>:<name>`) and keeps it working, or
  a `migration` entry lists it and rewrites it on load (a retired settings key or
  stored value, with the test that shows the rewrite);
- a new name fails until you record it:
  `CONTRACT_UPDATE=1 npm test -- test/unit/settings/contract.test.ts`, then commit the
  snapshot;
- every stored setting value a user could pick must load unchanged, unless a
  `migration` entry lists it.

`test/acceptance/upgrade-fixtures.test.ts` loads the data each release wrote
(`test/fixtures/releases/<version>/`).

`test/acceptance/release-requests.test.ts` is the same gate for the wire. Each release folder
also holds `requests.json`: what that release sent to the provider for a fixed
table of cases (URL, header names, JSON body). HEAD runs the table and diffs it.
A removed field, a changed value, or an added field fails unless
`test/fixtures/request-diff-allowlist.json` has a row with a reason and
a ref (a `src/deprecations.ts` id or `#<pr>`); a row that matches nothing fails
too. Capture a release with
`npm run capture:release-fixtures -- <version> --requests` (it runs
`npm ci` in a checkout of the tag, so it needs the network).

## Experimental features

An experiment (`src/experiments.ts`) is off by default. The user turns it on in
Settings → Agent → Experimental. Until it graduates it is outside the contract
([ADR 0018](../adr/0018-experimental-features-are-outside-the-contract.md)).

Outside the contract, so a minor release may change or remove them:

- the tools the experiment adds (its `tools` list), and their per-tool
  approval values;
- the experiment's stored value (`experiments.<id>`);
- the `details` shape of its tool results.

Inside the contract:

- the `experiments` settings key itself;
- an unknown experiment id never breaks a load: it is kept, and a value that
  is not a boolean is dropped.

The contract test leaves the experiment tools out of the `tools` group. To
remove an experiment, delete its entry and its code: no `src/deprecations.ts`
entry, one line in the release notes. Old sessions still open: the step row
shows the stored tool name (ADR 0006).
