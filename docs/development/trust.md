# Trust the change, not the tool

CI proves one claim: this test fails without the change and passes with it. Four
layers carry it: the **witness**, the PR **evidence** (command, counts,
artifact), an **agent review with evidence** by a reviewer that did not write it,
and a **regression gate**.

## Rules

The rules are in [AGENTS.md](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/AGENTS.md#rules),
the one rules list. This page explains how the witness and the review enforce
rules 1 and 8 (rule 1 includes `no-behavior-change`).

CI calls no model except the two reviewers (`opencode-pr-review.yml`), whose key lives in a
protected Environment behind a proxy (below). Every other CI job is deterministic. The
test manifest check enforces that every test file is listed in `test/manifest.json`.

## The witness contract

`npm run verify:witness -- --base origin/main --test-file <test> --src <path>`
reverts the `--src` diff, runs the test, restores it, and runs it again. The red
is an assertion; green follows. It rejects a loader/parser/compiler error, a
`TypeError` while the test file changed, and a run with no failed-test count; a
`TypeError` counts if the test file is identical at the base. Commit the source
first; the report is `logs/witness/<ts>/report.md`.

With no block in the PR body, CI computes it: the changed `test/**/*.test.ts` files are
the candidates, every changed `src/` file is reverted at once, and when that dies in
the loader (a new module) one source file at a time. The first assertion-level red
that turns green is the witness. A PR with a `src/` change and no changed test fails
with one line. The block below is the override, for a PR where the computed choice is wrong.

CI runs one PR-body block against the PR's base commit, with the base's verifier
scripts (the PR cannot replace its judge):

```markdown
<!-- witness
test: test/unit/agent/agent-conversation.test.ts
src: src/agent/conversation.ts
-->
```

A `src:` path is in `src/` or `scripts/` and in the diff; the PR may delete it.
A pure deletion uses `kind: removal`, a `gone:` path present at the base but not
the head, and an `absent:` text present under `src/` at the base and absent at
the head. A PR that changes `src/` needs a changed test CI can use as the witness, a
block, or the `no-behavior-change` label for a pure refactor. The Witness job proves the
label: the PR changes only `src/`, `test/`, `docs/`, and Markdown files, and
either no existing test (`test/manifest.json` aside) or a production bundle
byte-identical to the merge-base. A refactor that edits old tests
and changes the bundle needs a witness. A PR that
changes only tests, docs, or tooling skips the witness run.

## The sticky numbers comment

CI writes the test counts of every job and the witness result into one PR
comment marked `<!-- agentic-chat:numbers -->`; a run whose rendered numbers
are unchanged skips the write, so a late Witness/Sabotage artifact or a CI
rerun still updates the comment (`.github/workflows/numbers.yml`,
`scripts/numbers-comment.mjs`). Nobody types those numbers in the PR body. The
workflow runs from the default branch on a completed CI, Witness or Sabotage
run, so fork PRs get the comment too and PR code never holds the write token;
it reads the uploaded artifacts as JSON only.

## Agent review

CI runs two reviewers of
[opencode-pr-review](https://github.com/tardigrde/opencode-pr-review) in
parallel (`.github/workflows/opencode-pr-review.yml`), after a green `CI` on a
same-repo PR (not Renovate, not a fork). The owner can start them by hand:
`gh workflow run opencode-pr-review.yml -f pr=<number>`.

| Reviewer | Prompt | Access | Blocks |
|---|---|---|---|
| bug hunter | `.github/review/hunter.md` | shell, a throwaway copy it may edit | yes |
| design | `.github/review/design.md` | read only | never |

A blocker is an inline thread; non-blocking notes are posted in one summary comment. Answer every inline thread and resolve it; the ruleset needs no open thread. The answers: `Fixed in <sha>`, `Not a bug`, or `Partly fixed`. A non-blocking note does not block the merge: write it down (an issue or the local notes) and fix it in this PR or a follow-up PR.

The `verdict` job turns the hunter's findings file into one verdict per diff
(BRAIN-44 P3):

1. Only a finding with a proof (a command and its output) counts.
2. `scripts/post-verdict.mjs` computes `FAIL` for a proven, new, `high`
   finding, or any proven finding that makes an approval, token, secret or vault
   write more permissive; `PASS+NOTES` for any other proven finding, otherwise
   `PASS`. Each listed finding is labelled `BLOCKS: fix in this PR` or
   `NOTE: not a blocker; write it down (issue or local notes), fix it here or in a follow-up PR`. The model never types the
   verdict.
3. It posts the comment (`Reviewer: agent-review ...`, with `Patch:`) and the
   `review/verdict` status. The required `review` check fails until the first
   verdict at the head is `PASS` or `PASS+NOTES`. The first verdict at a head
   is final: a `FAIL` needs a fix and a new head. Each run of the check records
   the verdict it saw as an annotation on its own check run, which cannot be
   deleted, so deleting or editing the comment does not change it. A PR opened
   by a bot (Renovate, Dependabot) needs no verdict. A push makes the verdict
   stale.

The gate trusts a verdict from `github-actions[bot]` only when the reviewer
name starts with `agent-review`. A hunter run that times out, is skipped or
writes no findings gives an error status, not a pass.

How the key stays out of reach of the PR's code (the action's protected mode):

- The workflow, the prompts and every script run from `main`. The Environment
  `agent-review` allows `main` only, so a branch cannot read the key.
- The PR is data. The model runs as another unix user in its own copy of the
  PR, with no GitHub token and no model key.
- The key lives in a proxy that the model process cannot read.
- The spend cap of the key bounds the worst case.

The local reviewer (`npm run delegate -- review <pr> <worktree> "<focus>"`, see
`@verify-pr`) still writes a verdict the same way. It runs on the host with
read-only rules, but it may chain shell commands. A prompt injection in a PR
could chain a write, so the lead reads every diff before it runs anything.

`verify-witness` writes the witness block from a passing run
(`--pr <number>` puts it in the PR body), so it is never typed.

One account: `Reviewer` is a name, so independence is a convention, not a check.
CODEOWNERS names gate files. Required: `ci`, `e2e`, `witness`, `review`.

## Workers that edit

`npm run delegate -- work <worktree> <prompt-file> [--tooling]` lets a worker
implement in one task worktree (owner decision, 2026-12-15). The model is
`DELEGATE_MODEL` (default `opencode-go/deepseek-v4.1-flash`; the OpenCode Go
key also serves `opencode-go/muse-ember-1.1-free`). It never commits: the lead
reads the diff, commits and opens the PR.
`npm run delegate -- sandbox <worktree>` runs the escape probes and says which
ones it could not check.
Both need Linux with `bwrap` (bubblewrap) and the main checkout's
`node_modules`, and they run the sandbox scripts of the main checkout, never the
worktree's. `work` also needs `OPENCODE_GO_API_KEY` in the environment or the
main checkout's `.env`. `scripts/delegate-work.mjs` has four layers against the
2026-11-13 escape (a worker that made git run its own script). Layers 1 to 3
each block it during the run; layer 4 finds what is left after the run:

1. **Bubblewrap, no network.** Only the worktree keeps what the worker writes;
   `/tmp` and home are empty folders that are gone after the run, and `/run` is
   empty (no Docker, D-Bus or ssh-agent socket). In the worktree, the `.git`
   file, package files, `scripts/`, `config/`, the rules (`AGENTS.md`,
   `.agents/`) and CI files are read-only. The main checkout and the other
   worktrees are empty. There is no network and no host environment.
2. **OpenCode permissions** (`delegatePermissions`, mode `work`): no web tools,
   no commit, add or push, no chained shell commands, no edit of the protected
   paths or of other spellings of a path.
3. **No real key.** The key stays in the parent process, which runs the key
   proxy (`scripts/key-proxy.mjs`) on a unix socket. The socket is the only way
   out of the sandbox. The worker gets a one-run token and an empty OpenCode data
   folder: no other sessions and no other providers.
4. **Audit.** After the run, the script lists every changed, new or ignored
   path and stops (exit 3) on any path outside `src/`, `test/`, `docs/` and
   `styles.css` (plus `scripts/` and `config/` with `--tooling`), on tool
   config anywhere (any hidden file or folder such as `.vitepress` or
   `.obsidian`, `package.json`, mise, `.env`, `node_modules`), on a link that
   leads out of the worktree, on a nested repository, on a FIFO, socket or
   device, and on a `node_modules` that is no longer the link to the main
   checkout.

`--tooling` never lets the worker change the sandbox scripts, CI files or the
rules. The worker can read the system, the main checkout's `.git` and
`node_modules` (read-only); with no network, only the model sees what it reads.
Tests the worker writes run on the host when the lead runs them: the lead reads
the whole diff first.

## Adding a gate

A new check starts as a report that cannot fail. It may block only after it
caught a real product bug (a PR with `Found by:` naming it). At each release the
owner reviews the list and deletes what caught nothing. No new gate before testing v2 is done.
