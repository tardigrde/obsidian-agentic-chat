# 0017 — One permission posture: Safe/YOLO and the rows, no global policy

- Status: Accepted
- Date: 2026-12-11
- Issue: #595 (permission model)
- Amends: [ADR 0008](0008-approvals-are-inline-and-deny-by-default.md) (the ladder)

## Decision

Two things decide a tool call:

1. **The mode** (composer, runtime only, Safe at every start): Safe asks before
   a change, YOLO does not.
2. **The rows**: a per-tool row and an MCP server row, each Allow, Ask, or Deny.
   A row always wins over the mode.

The global "Before mutating tools" policy (`approval.mutating`) is retired. The
ladder, first match wins:

1. A private path or an unknown agent: deny (before the ladder).
2. The tool's own per-tool row.
3. An MCP tool: the server row (default Ask).
4. A built-in tool that changes the vault: Ask.
5. A read-only tool, a subagent dispatch: Allow.
6. YOLO turns an Ask from steps 3 and 4 into Allow; it never lifts a row. A
   recursive delete that came out Allow asks, unless the `delete` row is Allow.

There is no Read-only mode or toggle. A user who wants the agent to change
nothing sets the change tools and MCP servers to Deny.

A stored `approval.mutating` is read once on load and dropped
(`settings-approval-global-policy` in `src/deprecations.ts`, removed in 2.0.0):

- `deny`: every built-in change tool without its own row gets a Deny row, and
  every MCP server gets server approval Deny. A row already beat the global
  Deny and a server row did not, so every call gets the same answer as before.
- `allow`: it is dropped, so a change asks in Safe mode, and a notice at start,
  once, says how to allow a tool on purpose (a per-tool Allow, or YOLO).
- `ask` or anything else: dropped, nothing changes.

## Why

Three layers decided a call (global policy, rows, mode), and two of them could
silently disable the third: a global Allow made the Safe/YOLO switch do nothing,
and a global Deny did the same for YOLO. The global layer needed its own branch
for MCP tools (the #590 bug), and YOLO worked by rewriting the settings object.
A third persisted "Read-only" mode or toggle would have kept three systems under
a new name. The rows already express every choice the global policy offered, and
they are visible where the user changes them.

## Consequences

- The settings tab has no global row; the per-tool rows show "Default (ask)" for
  a change tool and "Default (allow)" for a read-only tool.
- A user who stored global Allow sees approval cards again after the update.
  This is an owner decision (2026-12-11): the safe direction, with a notice.
- After the migration, a built-in change tool added in a later release, or an
  MCP server installed later, starts at the normal default (Ask), not at the
  old blanket Deny. MCP servers start disabled (ADR 0013).
- A downgrade to 1.2 reads no global policy (so Ask) plus the Deny rows: what
  was denied stays denied.
- Tests that only need changes to run without a card use YOLO; a per-tool row
  is used only where per-tool behavior is the point.

## Links

- `src/agent/approval-policy.ts` (the ladder)
- `src/settings-schema.ts` (`RETIRED_SETTINGS`, the load migration)
- `test/unit/settings/global-approval-policy.test.ts`
- Claims APPR-11, APPR-13, APPR-14, SET-15
