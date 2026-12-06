# Trust the change, not the tool

CI proves one claim: this test fails without the change and passes with it. Four
layers carry it: the **witness**, the PR **evidence** (command, counts,
artifact), an **agent review with evidence** by a reviewer that did not write it,
and a **regression gate**.

## Rules

The rules are in [AGENTS.md](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/AGENTS.md#rules),
the one rules list. This page explains how the witness and the review enforce
rules 1, 10, and 11.

## The witness contract

`npm run verify:witness -- --base origin/main --test-file <test> --src <path>`
reverts the `--src` diff, runs the test, restores it, and runs it again. The red
is an assertion; green follows. It rejects a loader/parser/compiler error, a
`TypeError` while the test file changed, and a run with no failed-test count; a
`TypeError` counts if the test file is identical at the base. Commit the source
first; the report is `logs/witness/<ts>/report.md`.

CI runs one PR-body block against the PR's base commit, with the base's verifier
scripts (the PR cannot replace its judge):

```markdown
<!-- witness
test: test/agent-conversation.test.ts
src: src/agent/conversation.ts
-->
```

A `src:` path is in `src/` or `scripts/` and in the diff; the PR may delete it.
A pure deletion uses `kind: removal`, a `gone:` path present at the base but not
the head, and an `absent:` text present under `src/` at the base and absent at
the head. A PR that changes `src/` needs a filled block, or the
`no-behavior-change` label for a pure refactor. The Witness job proves the
label: the PR changes only `src/`, `test/`, `docs/`, and Markdown files, and
either no existing test (`test/manifest.json` aside) or a production bundle
byte-identical to the merge-base. A refactor that edits old tests
and changes the bundle needs a witness. A PR that
changes only tests, docs, or tooling skips the witness run.

## Agent review

After `ci` and `e2e` are green, run
`npm run delegate -- review <pr> <worktree> "<focus>"` (see `@verify-pr`). One
verdict per head (BRAIN-44 P3):

1. The finder (`OpenCode review`, CI, read-only, capped at 25 minutes) posts
   candidate findings. The script waits for it and writes its state to
   `logs/delegate/opencode-<pr>.md`.
2. The verifier (deepseek-v4.1-flash, a separate local run) proves the witness
   and confirms or rejects each finding by running something. It writes only
   `logs/delegate/review-<pr>.json`: each finding with the command it ran and
   that command's output.
3. `scripts/verdict.mjs` refuses an unproven review or one that leaves a
   finder finding unanswered (nothing is posted), and computes the verdict:
   `FAIL` for a confirmed blocking finding or a finder that did not run (`failed`,
   `skipped`, `pending`, `missing` are not "no findings"); `PASS+NOTES` for a
   confirmed note; otherwise `PASS`. The model never types the verdict.
4. The script posts it and re-runs the required `review` check, which fails
   until the first verdict at the head is `PASS` or `PASS+NOTES`. The first
   verdict at a head is final: a `FAIL` needs a fix and a new head. Each run
   of the check records the verdict it saw as an annotation on its own check
   run, which cannot be deleted; a later run keeps the first record, PASS or
   FAIL, so deleting or editing the comment does not change it. A run records
   a PASS only when it passes. An edited verdict comment with no record is
   recorded as FAIL: the head is burned, and only a new head can pass. A PR
   opened by a bot (Renovate, Dependabot) needs
   no verdict. A push makes the verdict stale.

### The CI reviewer

`.github/workflows/agent-review.yml` runs the same verifier in CI. The owner
starts it by hand: `gh workflow run agent-review.yml -f pr=<number>`. (An
automatic start after a green `CI` on an owner PR is added once the reviewer is
proven on past PRs.) It posts the verdict comment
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
