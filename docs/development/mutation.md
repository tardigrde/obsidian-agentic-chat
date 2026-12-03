# Mutation testing

A green suite proves tests pass; mutation testing proves tests can fail. Stryker
changes the source step by step and runs the suite. A surviving mutant is a
missing assertion or an equivalent change that no test can observe.

## Run it

```bash
npm run mutation
STRYKER_MUTATE=src/agent/session-swap-queue.ts npm run mutation   # narrow locally
```

Run it weekly locally. It is not a CI job and not a gate.

## Matrix

The default matrix is the five UI hot spots, the files with the most fix
commits: `src/ui/chat-view.ts`, `src/ui/approval-card.ts`, `src/main.ts`,
`src/ui/assistant-bubble.ts`, and `src/ui/session-list-modal.ts`. The list is
`HOT_SPOTS` in `stryker.config.mjs`. Add a module only when its tests run fast
and assert observable behavior.

## Score

There is no break threshold, so the run never fails on the score. It prints a
score per file. Colors use high 80 and low 60.

First run (2026-11-17, concurrency 4, 2,015 mutants, about 20 min):

| File | Score | Mutants |
|---|---|---|
| `src/ui/session-list-modal.ts` | 61.9% | 155 |
| `src/ui/approval-card.ts` | 61.6% | 485 |
| `src/ui/chat-view.ts` | 41.1% | 591 |
| `src/ui/assistant-bubble.ts` | 33.1% | 531 |
| `src/main.ts` | 11.1% | 253 |
| total | 41.8% | 2,015 |

`src/main.ts` is mostly Obsidian wiring that only e2e reaches, so a low score is
expected. Use survivors in `chat-view.ts` and `assistant-bubble.ts` for the next
`test/ui/` tests. The run exceeds the 15 min target; narrow it with
`STRYKER_MUTATE`.

## Reading a survivor

1. A line that cannot affect an observable result is equivalent. Say so.
2. Otherwise write the smallest test that fails without it, in the module's
   normal suite.
3. If the test would be slow or flaky, keep the survivor and record why.

Do not chase 100%. The score is a signal about test strength, not a release goal.
For a defect that reaches a release, see
[measure.md](measure.md#when-a-defect-escapes).
