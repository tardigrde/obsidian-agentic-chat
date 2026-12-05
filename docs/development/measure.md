# Measuring the factory

Two numbers tell whether a factory change helped (BRAIN-44 P0). Write the
expected result before the change, then compare.

## Factory stats

```bash
npm run factory:stats                 # the last 30 merged PRs, bots excluded
npm run factory:stats -- --window 60 --json
```

It reads GitHub and prints: the share of fix PRs, the `Found by:` layers of
fix PRs and the share a gate caught before merge, the median CI time of a green
PR, CI runs per PR, and verdicts per PR. Owner turns and Claude tokens are not
on GitHub, so the table says "not measured". Judge the trend over windows of
30 PRs, not single PRs.

## Replay benchmark

```bash
npm run replay -- --validate --write   # find each case's behavior tests
npm run replay -- --run [--case <pr>]  # the factory on each case (OpenCode Go quota)
```

`test/replay/cases.json` lists merged fixes from the 2026-12-03 bug
classification: wrong oracle, fake world, and nobody claimed it. For each case
a worker gets only the bug report, in a throwaway copy of the fix's parent: a
new one-commit repository, so the history cannot show the fix. Scoring uses a
fresh copy that takes only the worker's `src/`, so a changed test setup,
`node_modules`, or commit cannot pass a case.

The case passes when the fix's behavior tests pass: the tests that fail on an
assertion before the fix. A test that fails only because it calls a name the
real fix added does not count, because a different correct fix uses other
names. A case without a behavior test is dropped.

The worker and the scoring run in `bwrap`. The filesystem is read-only; the
home folder, this repository's checkouts, and opencode's repository snapshots
are hidden. Only opencode, its config and data, Node, and `node_modules` are
mounted back. Two limits stay: old opencode sessions are readable if the worker
queries opencode's SQLite file on purpose (its Go login lives there), and the
network is open, because the model needs it. The prompt forbids looking the fix
up. A worker that never started is reported as `infra`, not as a miss.
Results go to
`logs/replay/` (not committed). Never in CI.

## When a defect escapes

Reproduce it with the smallest user action, and name the missing assertion,
not the wrong line. Add the regression test first, so it fails on the commit
that shipped the defect. Put `Found by: <layer>` in the fix PR body: `review`,
`chaos`, `e2e`, `unit`, `eval`, `user`, `ci`, or `dogfood`.

## Learning loop (BRAIN-44 P10)

- A fix PR names the layer that found the defect: `Found by: <layer>` in the PR
  template. `factory:stats` counts it. CI does not enforce it yet.
- Once a month, run a `correct` pass: read the fix PRs of the month, group the
  mistakes by class, and turn each repeated class into a check or a lens answer
  (one PR).
- Who merges is fixed by `AGENTS.md` rule 12 (static classes: a small bug fix,
  a docs change, a small chore). There is no earned-autonomy score.
