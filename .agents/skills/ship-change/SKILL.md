---
name: Ship Change
description: Use for any code change in this repo: bug, feature, refactor, or dependency upgrade. Routes the work, requires a witness test, and runs the lowest verify lane that can actually fail.
---

# Ship change

Own one change end to end: plan, implement, verify, report evidence. Commands,
tiers, and rules: [testing.md](../../../docs/development/testing.md).

```bash
npm run verify -- plan                 # first: the exact commands this diff needs
npm run verify -- change <test>        # the witness loop: red before, green after
npm run verify -- eval --canary        # a prompt, tool, or agent-loop change (live, local)
```

Run every command `plan` prints; it always ends with `check`, the merge gate.

## Rules

The rules are in `AGENTS.md` (Rules). The ones you meet on every change: a
witness shown red first, the lanes `plan` prints with counts, an
`expectUserSees` assertion for UI, and the canary for a prompt or tool change.

## Route

| Request | Route |
|---|---|
| Bug | Reproduce on the user's surface first (replay for agent behavior, e2e for UI). Then fix the root cause and re-run the repro. |
| New or changed behavior | Name the entry points and their feature-map rows before code. Then the smallest change plus the witness. |
| Refactor | Behavior stays. Capture the baseline, change the shape, prove the same checks pass. |
| Dependency or Obsidian upgrade | Baseline, bump, prove the resolved version (`npm ls`, lockfile), re-run behavior checks. |
| Unknown correct behavior | Do not build to a guess. One recorded run with one falsifier (`@app`), then decide. |

## Intake (the owner asks in plain words)

The owner does not read code. Before any code:

1. **Restate** the request in two or three plain sentences. Name what the user
   will see change.
2. **Write plain claims**: one sentence each, in the user's words ("I type -5
   and the field shows 0 with a note"). Look at the matching claims in
   `.agents/skills/app/features/` first; a new claim is `draft`.
3. **Ask only about real ambiguity.** Never ask about code or tooling.
4. **One "ok"** from the owner on the claims is the only touch before the PR.
   The claims then become the acceptance tests.

A GitHub issue made from `.github/ISSUE_TEMPLATE/request.md` carries the same
parts. The label `agent-ready` means the owner approved its claims; the agent
then works and opens a PR. After **two failed rounds** (a FAIL verdict or red
CI that one fix did not clear) the agent stops, writes what it found, and asks.
For UI work, show a throwaway HTML prototype of the change before building it.

## Feature loop

1. Read the matching file in `.agents/skills/app/features/`.
2. List every entry point the change touches: slash command, palette command,
   settings row, composer control, agent tool, subagent. Name the e2e assertion
   for each changed one.
3. Name the witness and watch it fail.
4. Implement the smallest change that makes it pass.
5. Run what `plan` prints. On a desktop, wrap app runs in `npm run nested --`.
6. Update the feature-map row: entry points, proof, status.
7. Report: command, exit code, counts, the `run-result.json` path.

## Bug loop

1. Reproduce where a user would see it. Not reproducible? Tighten the
   conditions or instrument until it fires. No "might fix".
2. Commit the failing repro before the fix.
3. Fix the root cause. A guard is a fix only when the state it handles is
   legitimate.
4. Re-run the repro. Unit tests show branch behavior, not bug absence.

## Done means

- The witness exists and was shown failing first.
- The lanes `plan` printed are green, with counts.
- Changed entry points have an e2e assertion and a current feature-map row.
- The lenses `plan` named are answered in the PR.
- A prompt or tool change has its canary table in the PR.
- The evidence is in the report, not "it works".

## Test quality

Prefer no test over a bad test. A bad test mocks the subject, mirrors the
implementation, or would be deleted right after it proved the fix.

## After the change

A reviewer agent posts one verdict after CI is green (`@verify-pr`). Merge
follows AGENTS.md rule 12.
