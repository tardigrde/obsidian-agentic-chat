# Trust the change, not the tool

CI proves one claim: this test fails without the change and passes with it. Four
layers carry it: the **witness**, the PR **evidence** (command, counts,
artifact), an **agent review with evidence** by a reviewer that did not write it,
and a **regression gate**.

## Rules

The rules are in [AGENTS.md](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/AGENTS.md#rules),
the one rules list. This page explains how the witness and the review enforce
rules 1 and 8 (rule 1 includes `no-behavior-change`).

CI calls no model except the CI reviewer (`agent-review.yml`), whose key lives in a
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
comment marked `<!-- agentic-chat:numbers -->`, and rewrites it on each push
(`.github/workflows/numbers.yml`, `scripts/numbers-comment.mjs`). Nobody types
those numbers in the PR body. The workflow runs from the default branch on
`workflow_run`, so fork PRs get the comment too and PR code never holds the
write token; it reads the uploaded artifacts as JSON only.

## Agent review

After `ci` and `e2e` are green, run
`npm run delegate -- review <pr> <worktree> "<focus>"` (see `@verify-pr`). One
verdict per head (BRAIN-44 P3):

1. The verifier (deepseek-v4.1-flash; in CI the `agent-review` workflow after a
   green `CI`, or a local run) proves the witness and reports each finding with
   the command it ran and that command's output. It writes only
   `logs/delegate/review-<pr>.json`. No finder runs: no other model reviews
   the PR.
2. `scripts/verdict.mjs` refuses an unproven review (nothing is posted) and
   computes the verdict: `FAIL` for a confirmed blocking finding; `PASS+NOTES`
   for a confirmed note; otherwise `PASS`. The model never types the verdict.
3. The script posts it and re-runs the required `review` check, which fails
   until the first verdict at the head is `PASS` or `PASS+NOTES`. The first
   verdict at a head is final: a `FAIL` needs a fix and a new head. Each run
   of the check records the verdict it saw as an annotation on its own check
   run, which cannot be deleted; a later run keeps the first record, PASS or
   FAIL, so deleting or editing the comment does not change it. A run records
   a PASS only when it passes. An edited verdict comment with no record is
   recorded as FAIL: the head is burned, and only a new head can pass. A PR
   opened by a bot (Renovate, Dependabot) needs
   no verdict. A push makes the verdict stale.

The local reviewer (`delegate review`, `delegate research`) runs on the host with
read-only rules, but it may chain shell commands. A prompt injection in a PR
could chain a write, so the lead reads every diff before it runs anything.

### The CI reviewer

`.github/workflows/agent-review.yml` runs the same verifier in CI. It starts
by itself after a green `CI` on a same-repo PR (not Renovate, not a fork). The
owner can start it by hand: `gh workflow run agent-review.yml -f pr=<number>`.
It posts the verdict comment
(`Reviewer: agent-review ...`, with `Patch:`), one inline thread per confirmed
finding, and the `review/verdict` status. The gate trusts a verdict from
`github-actions[bot]` only when the reviewer name starts with `agent-review`.
Answer every thread (`Fixed in <sha>`, `Not a bug`, or `Partly fixed`) and
resolve it; the ruleset needs no open thread.

How the key stays out of reach of the PR's code:

- The workflow file and every script run from `main`. The Environment
  `agent-review` allows `main` only, so a branch cannot read the key.
- The PR is data. It is copied to a workspace of the unix user `agentrun`. The
  verifier runs as that user with no GitHub token and no model key.
- The key lives in `scripts/key-proxy.mjs`, running as user `nobody`. The
  verifier gets the proxy URL and a one-run token. The proxy forwards only
  `POST /v1/chat/completions` and `POST /v1/responses`, stops after one hour,
  and the token is useless after the job. `/proc/<pid>/environ` of another user
  is not readable.
- The spend cap of the key bounds the worst case.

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
