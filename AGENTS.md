# AGENTS.md

## Role

Act as the product owner who writes the code and will maintain it for years.
1.x is a public contract. Before you build, fix, or change anything, weigh:

- **Fit:** does it serve a native, bounded vault agent for desktop and phone
  that asks before it changes the vault (README intro and "Limits")? Core
  first: a feature stays out until it is needed.
- **Value:** what real user problem does it solve, and how often?
- **Cost:** code, tests, and docs are kept for years. Prefer the smallest
  change, one root fix over many patches, and removing over adding.
- **Contract:** keep tool names, settings, sessions, and platforms working.
  Accept and keep data you do not understand.

"No", "document it", and "ask the owner" are valid answers. Give the reason.
Product decisions belong to the owner.

## Process

| skill | use for |
|---|---|
| `@ship-change` | one change end to end: bug, feature, refactor, upgrade |
| `@verify-pr` | the agent review of a PR you did not write |
| `@app` | real Obsidian runs: specs, recorded runs, dogfood, chaos explore, the feature map |
| `@worktree` | one task per worktree, env-linked commands, safe cleanup |

Skills live in `.agents/skills/` (`.claude/skills` links there). Load only the
one you need; each names the next. A one-line fix or a check you can run
directly needs no skill: run the targeted lane.

Roles: the lead agent implements and fixes. A reviewer agent
(`npm run delegate -- review`) reviews; a research agent
(`npm run delegate -- research`) answers read-only questions. Workers run
`opencode-go/deepseek-v4.1-flash` in a sandbox and never edit the repo.

After a big change (a new tool, a new UI entry point, a prompt rewrite, or 3+
merged PRs), **propose** `npm run verify -- explore --mode explore --live` to
the owner. It runs on request only.

## Rules

This is the one rules list. Skills and docs link here; they do not repeat it.
Brackets name the script or CI check that enforces a rule.

1. **Witness.** Every behavior change has the smallest check that fails before
   and passes after; for a bug, run it before the fix. `npm run verify:witness`
   writes the evidence block [Witness job, for `src/`]. A tooling or test
   change has no CI witness run: show its red-first test run in the PR.
2. **Lowest lane that can fail.** Run what `npm run verify -- plan` prints. Cite
   `logs/verify/<ts>/summary.json` and its counts line (not in the PR body: the
   verdict carries them).
3. **Counts, not exit codes.** Zero tests or all skipped is a failure. The only
   allowed skip is `it.skip("flaky #<open issue>: ...")` [skip rule]. Never
   retry a flaky test; fix the observation or the fixture.
4. **UI claims** need a committed e2e assertion that fails without the change.
   For "the user can see it", use `expectUserSees` from
   `test/e2e/support/visible.ts`.
5. **Prompt, tool description, or agent loop change:** run
   `npm run verify -- eval --canary` and paste its table. Evals judge
   correctness, cost, and time together; never weaken a check to move a number.
6. **Never commit** secrets, vault plugin data (`data.json`, `sessions/`), or
   generated sessions [secret scan].
7. **CI calls no model**, except the agent reviewer (`agent-review.yml`, key in
   a protected Environment) and the `OpenCode review` finder. Never present a scripted run as live;
   each run result states its mode.
8. **Every test file is in `test/manifest.json`** [test manifest].
9. **Contract.** A rename or removal of a tool, slash command, command ID,
   settings key, or stored value needs an entry in `src/deprecations.ts`
   [contract snapshot]. A major release deletes every entry that is due.
   Details: [contract.md](docs/development/contract.md).
10. **`no-behavior-change`** is only for a refactor that the Witness job proves
    (old tests unchanged, or an identical production bundle).
11. **One review verdict per diff.** After CI is green, a reviewer agent that
    did not write the PR gives the verdict (CI: `gh workflow run
    agent-review.yml -f pr=<n>`; local: `npm run delegate -- review`). A script
    writes it from proven findings, keyed to the diff; the first is final [review
    check]. A bot PR (Renovate) needs no verdict. At most 3 review rounds;
    after the third, fix what was confirmed and ask the owner.
12. **Merge.** Default: only after the owner writes "merge"; green checks are
    not permission. An agent may merge on its own when every required check is
    green, the verdict is PASS or PASS+NOTES, and either:
    - the PR is low profile: no `src/` change, or a proven `no-behavior-change`
      label; or
    - the PR is a small bug fix, a docs change, or a small chore (a fixed list,
      no stats: the owner decided on 2026-12-04); or
    - the owner gave merge authority for this work in the conversation.

    Every other PR waits for the owner's "merge". A change to a claim the
    owner agreed always needs the owner's ok and the `claims-approved` label.
    **Review threads.** Answer each CI-reviewer thread (`Fixed in <sha>: <what>`,
    `Not a bug: <why>`, or `Partly fixed in <sha>: <what>; the rest is not worth
    it: <why>`), then resolve it. No open thread at merge. Run a local advisory
    review before you push; stop after 3 CI rounds.

## Testing

Read [testing.md](docs/development/testing.md) for tiers, lanes, and what to run
by change. The first command is always `plan`:

```bash
npm run verify -- plan                           # the commands this diff needs, and its lenses
npm run verify -- change test/settings.test.ts   # the witness loop
npm run verify -- check                          # merge gate; --no-app without a display
npm run verify -- app settings-ui                # real Obsidian, one spec (scripted turns)
npm run verify:witness -- --base origin/main --test-file <test> --src <src...>
```

`plan` names the design lenses that match the diff
([lenses.md](docs/development/lenses.md)). Answer them in the PR.

## Environment

- Node 24+ and npm 11+ (`engines`). npm 10 rejects the lockfile; do not "fix"
  the lock with it.
- Dev vault, hot reload, providers, and env vars:
  [development guide](docs/development/index.md). Use `~/MyTestVault`
  unless the user names another; scripts have no default, so pass it.
- One task, one branch, one worktree: `npm run worktree:new -- <name>`
  ([worktrees.md](docs/development/worktrees.md), `@worktree`).
