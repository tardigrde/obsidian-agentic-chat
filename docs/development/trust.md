# Trust the change, not the tool

CI proves one claim: this test fails without the change and passes with it. Four
layers carry it: the **witness**, the PR **evidence** (command, counts,
artifact), an **agent review with evidence** by a reviewer that did not write it,
and a **regression gate**.

## The eight rules

1. Merge only when the owner writes "merge".
2. Cite `logs/verify/<ts>/summary.json` and its per-tier counts line.
3. Zero tests or all skipped fails. The only T1/T2 skip is
   `it.skip("flaky #<open issue>: ...")`.
4. No model in CI; live work is local, with a key and display. Exception: the
   advisory `OpenCode review` job (`.github/workflows/opencode-review.yml`), never
   a gate.
5. Never present scripted as live; each run result states its mode.
6. Never retry a flaky test; fix the observation or the fixture.
7. No `no-behavior-change` for a behavior change or a deletion.
8. Every test file is in one `test/manifest.json` group.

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

After `ci` and `e2e` are green, a reviewer posts one verdict comment
(`npm run delegate -- review <pr> <worktree> "<focus>"`; see `@verify-pr`):

```text
Verdict: PASS | PASS+NOTES | FAIL
Head: <sha>  Reviewer: <agent, not the author>
Witness: <command>, before fix FAIL (assertion), after fix PASS (counts)
Fast lane: PASS (X passed, Y files) | CI (ci + e2e green at this head)
Behavior change: none | yes (<one line>)
Notes: none | <max 5 bullets>
```

The reviewer confirms or rejects each `OpenCode review` finding for the head.
The state is the first line of `logs/delegate/opencode-<pr>.md`: only `pass`
means the finder ran; `failed`, `skipped`, `pending`, or `missing` is not "no
findings".

A push makes the verdict stale. The `review` check (`Review report`) never fails;
it reports a verdict at the head, an open `FAIL`, and PR size. The owner reads the
verdict and notes, then merges.

One account: `Reviewer` is a name, so independence is a convention, not a check;
review is advisory. CODEOWNERS names gate files. Required: `ci`, `e2e`,
`witness`.
