---
name: factory
description: Orchestrate a goal that spans several PRs (refactor, feature, cleanup batch) - split it, implement each PR as the lead agent, get an agent review per PR, merge per AGENTS.md rule 12, then propose an explore run. Use when the user gives a goal with /factory <goal>.
argument-hint: <goal, for example "refactor the UI so behavior stays the same but the architecture is simpler">
---

# Factory

The goal is the argument. You are the lead agent: you map, split, implement,
fix, and report. A reviewer agent reviews; a research agent answers read-only
questions when you ask. Merge follows AGENTS.md rule 12.

Each PR follows `@ship-change`. The flow, step by step:

| Step | Command |
|---|---|
| map, list behaviors and tests, split into few PRs | read code; one line per PR in `NEXT.md` |
| research | `npm run delegate -- research <name> "<question>"` |
| one worktree per PR | `npm run worktree:new -- <name>` |
| plan, witness, change, verify | `npm run verify -- plan`, then what it prints |
| open and mark ready (a draft gets no `e2e` or OpenCode finder) | `gh pr create` with the template; then `gh pr ready <pr>` |
| review after `ci` and `e2e`; waits for the finder | `npm run delegate -- review <pr> <name> "<focus>"` |
| fix confirmed findings; review again at the new head | push, then review |
| merge | AGENTS.md rule 12: the owner's "merge", or agent merge for a low-profile PR, a small bug fix, docs change or small chore, or with the owner's authority |
| after a big change or 3+ merged PRs | **propose** `npm run verify -- explore --mode explore --live` |
| clean up | `npm run worktree:cleanup -- --dry-run`, then `--apply` |


## Map and split

1. Read the code the goal touches. For a refactor, list the behaviors that must
   not change and the test that pins each. A behavior with no test gets one
   first.
2. Cut the goal into as few PRs as the risk allows.
   Write the plan in `NEXT.md` (git-ignored): one line per PR with its witness.
3. Merge `main` into the next branch after each merge, fix conflicts, re-run
   `check`.

## Rules

- The `AGENTS.md` rules apply to every PR; merge follows rule 12.
- The lead agent implements and fixes. Delegates never edit the repo: the
  sandbox gives them read access and one output file.
- A refactor PR must not change behavior. If a test must change, stop and say
  why.
- Prefer deleting code over adding layers. Report lines removed and files
  touched.
- Report per PR: what changed, the witness, the counts, the verdict.
- After a big change, or three or more merged PRs, **propose** one explore run
  (`@app`). It runs on request only.

## The reviewer agent

`scripts/delegate.sh` runs opencode (`opencode-go/deepseek-v4.1-flash` by
default, `DELEGATE_MODEL` to change it) with a sandbox: read-only tools, a shell
allowlist, no web, no `.env`, and one writable file. It cites green CI instead
of re-running `check`, proves the witness with `scripts/verify-witness.mjs`, and
writes its proven findings as JSON; `scripts/verdict.mjs` turns them into one
verdict comment. The required `review` check fails until the first verdict at
the head is PASS. A push makes it stale; ask for a new review at the new head.

### Order for each PR

1. Keep the PR a **draft** while you implement. A draft skips `e2e` and the
   OpenCode finder. `ci`, `witness`, and `review` (red, no verdict yet) still run.
2. When the fast checks pass locally, run `gh pr ready <pr>`. That starts `e2e`
   and the OpenCode finder (`OpenCode review`) on the head.
3. Run `npm run delegate -- review` only after `ci` and `e2e` are green. It waits
   for the finder (up to `DELEGATE_OPENCODE_WAIT` seconds, default 1800) and gives
   the reviewer the finder's state on the first line of
   `logs/delegate/opencode-<pr>.md`. Only `pass` means the finder ran; `failed`,
   `skipped`, `pending`, or `missing` is not "no findings": the verdict is FAIL.
4. The reviewer confirms or rejects each finding in the verdict. You fix every
   **confirmed** finding and push. For each note you do not fix, say why in the
   PR. A rejected finding needs no change.
