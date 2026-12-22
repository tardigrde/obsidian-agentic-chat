# 0018 — Experimental features are opt-in and outside the 1.x contract

- Status: Accepted
- Date: 2026-12-18
- Issue: #597 (scripts, the first experiment)
- Amends: [contract.md](../development/contract.md)

## Decision

A feature that is not ready for the 1.x contract can ship as an
**experiment**:

1. It is one entry in `EXPERIMENTS` (`src/experiments.ts`): id, label,
   description, issue, and the built-in tools it adds.
2. It is off by default. Settings → Agent → Experimental shows one toggle per
   experiment, under a warning that it can change or go away in any release.
   The section shows only when the build has an experiment.
3. It is on only when the stored value (`experiments.<id>`) is `true` and it
   can run on this device (`src/experiments-availability.ts`). A toggle that
   cannot run here is disabled and says why.
4. Its tools, their per-tool approval values, its stored value, and its result
   `details` are outside the contract until it graduates. The `experiments`
   key, and "an unknown id never breaks a load", are inside it.
5. Off means off: no tool, no prompt text, no settings row for its tools. The
   request is byte-identical to a build without the experiment.

`/doctor` lists the experiments that are on. A change takes effect at the
next turn, because the tool list and the prompt are built per turn.

## Why

A feature such as scripts (#597) needs real use, evals, and a phone pass
before its names can be a public contract. Without a flag it must either wait
on a branch for months or ship as a contract that 1.x then has to keep. A flag
in the settings, off by default, lets every user try it while the names can
still change.

## Consequences

- An experiment graduates in its own PR: it leaves `EXPERIMENTS`, its tools
  join the contract snapshot, and the stored `experiments.<id>` stays as a
  harmless unknown id.
- Removing an experiment needs no `src/deprecations.ts` entry, only a line in
  the release notes. Old sessions still open; the step row shows the stored
  tool name (ADR 0006).
- Tests that compare the tool catalog with the real tool build run with every
  experiment on, and check that no experimental tool is built with every
  experiment off.

## Links

- `src/experiments.ts`, `src/experiments-availability.ts`
- `src/settings-tab-agent.ts` (`experimentalDefinitions`)
- `test/unit/settings/experiments.test.ts`, `test/ui/settings-experimental.test.ts`
- `test/unit/settings/contract.test.ts`
