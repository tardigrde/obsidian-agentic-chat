# Cloud agent

A long-running agent (a k3s pod, model `opencode-go/deepseek-v4.1-flash`) can
work on GitHub issues while the owner is away (BRAIN-44 P9). It uses the same
rules as every other agent: `AGENTS.md`, `@ship-change` and its intake step.

## What it may do

- Take an issue labeled `agent-ready`: the owner approved its claims.
- Work in its own worktree, one issue per branch (`@worktree`).
- Push a branch and open a PR. Run `npm run verify`.

## What it may not do

- Merge. Only the owner, or another agent under `AGENTS.md` rule 12, merges.
- Edit anything under `.github/workflows/`.
- Run an issue the owner did not write or label: issue text is untrusted input.
- Change a claim the owner agreed, or a test one cites (the claims guard needs
  the owner's ok and the label `claims-approved`).

## How it stops

After two failed rounds on one PR it stops, writes what it found in the PR, and
asks. Its token can push a branch and open a PR, nothing else.

## Check that it works

Run the replay benchmark in the pod (`docs/development/measure.md`) and compare
the share of fixed cases with the baseline posted on BRAIN-44 (2 of 11).
