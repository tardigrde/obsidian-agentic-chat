# Measuring the factory

Two numbers tell whether a factory change helped (BRAIN-44 P0). Write the
expected result before the change, then compare.

## Factory status

`npm run factory:status` prints the open PRs: each required check, open review
threads, auto-merge, and who must act next (author, CI, reviewer, GitHub).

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
