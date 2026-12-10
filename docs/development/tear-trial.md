# Tear trial

Status: trial only. Tear is not part of the `verify` gate. This page records
what the trial ran, what it found, and what blocks adoption.

Tear (github.com/anomalyco/tear, npm `@anomaly/tear`) has two layers:

- Property tests (`@anomaly/tear/pbt/vitest`): generated inputs in Vitest,
  shrinking, replay tokens. This competes with `fast-check`.
- Model tests (`tear test *.tear.ts`): seeded sequences of actions against
  real code, concurrent rounds, shrinking of failed sequences, replay
  tokens. Model tests need Bun on PATH.

## Run the trial

Bun must be on PATH (`tear doctor` checks). The npm scripts set `TEAR_BUN`
to the wrapper in `test/tear/`, which preloads the Obsidian mock (see
"Friction" below).

```bash
npm run test:tear            # session model test, 200 runs
npm run test:tear:plant-bug  # same test with the planted bug on; must fail
npm run test:tear:concurrent # overlapping appends; masked by issue #633
```

The property trial is a normal Vitest file, so the usual lane runs it:

```bash
npm run verify -- change test/unit/agent/tear-pbt.test.ts
```

Files: `test/tear/session-host.ts` (shared host over `FakeAdapter`),
`test/tear/session.tear.ts`, `test/tear/session-concurrent.tear.ts`,
`test/unit/agent/tear-pbt.test.ts`. Synthetic text only in actions: replay
tokens record the steps, so real vault text must never enter a tear test.

## Results (2026-12-10, tear 0.3.0, Bun 1.4.5)

| Run | Result |
|---|---|
| `test:tear` | PASS 200/200 runs, 2400 steps |
| `test:tear:plant-bug` | FAIL as designed: `side-count` expected 1, observed 0; shrunk 7 steps to 2; replay token reproduced the same failure with `--twice` |
| `test:tear:concurrent` | PASS (masked) 30/30: every run hits the fork in #633 at step 1 |
| tear-pbt in Vitest | PASS; with `recordSpend` temporarily accepting negative amounts it failed with minimal case −1 vs 0, a `.tear-failures/` entry, and a `PBT_REPLAY=` token (reverted after) |

Finding: issue
[#633](https://github.com/tardigrde/obsidian-agentic-chat/issues/633) —
overlapping `appendMessage` calls build entries from the same leaf, so the
file holds two message entries under one parent and the context keeps only
the last. The concurrent test carries it as
`knownBug("concurrent-append-fork", …#633)`. Reachability in production is
unconfirmed: the one caller (`AgentSessionEventRecorder`) runs in the
sequential agent loop. Severity and fix timing are the owner's call.

## Friction found

- Bun is a new toolchain requirement. CI would need a Bun install step.
- The `obsidian` npm package ships types only. Vitest aliases it to
  `test/mocks/obsidian.ts`; Bun has no such alias in tear's spawn mode:
  tear runs `bun <cli> …` (no bunfig preload) and loads the test file with
  a dynamic import (plain `onResolve` plugins do not apply there, and a
  nested tsconfig `paths` map is ignored). The trial uses a `TEAR_BUN`
  wrapper (`test/tear/bun-with-obsidian-mock.sh`) plus a preload with
  `build.module` (`test/tear/bun-preload.ts`). This works, but it is
  bespoke wiring to maintain.
- Maturity: the tear repo was created on 2026-12-10, is at 0.3.0, and has
  no release tags. APIs can still break.

## Recommendation

Do not adopt yet. Keep the trial manual and out of `check`. Revisit when
tear reaches 1.0 or has a few months of releases. Adoption criteria:

1. The concurrent-append fork (#633) is fixed or consciously accepted, so
   the masked test can run unmasked in a gate.
2. Bun in CI is acceptable, and the `TEAR_BUN` wrapper is replaced by
   first-class alias support if tear adds it.
3. A tear test catches a bug that `fast-check`, sabotage, or e2e missed.
   (Met once already: #633.)

If adopted later, the order is: wire a `verify` lane that writes
`summary.json` counts like every other lane, then add the agent-loop fake
LLM service case. Tear does not replace real-Obsidian e2e, live evals,
chaos explore, sabotage, or (yet) `fast-check`.
