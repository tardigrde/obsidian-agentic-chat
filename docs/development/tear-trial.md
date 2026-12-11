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
npm run test:tear:settings   # SettingsStore notify ordering; masked known bug
npm run test:tear:steering   # steering conservation over a real AgentService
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

## Phase 2 (2026-12-11): the wide hunt

Method: 10 read-only slice agents proposed ~47 candidates. I deduped to
~29 model behaviours and ~16 property rules. Five stress-test agents then
tried to kill each survivor against existing coverage and harness limits.
What remains below is implemented in this branch. Live bugs are witnessed
with `it.fails` (Vitest) or `knownBug` (tear) so the suite stays green and
flips loud when fixed. No new issues were filed for phase 2, per owner
instruction; fix order is the owner's call.

### Verified live bugs (each fails on current code, first-hand)

| # | Bug | Witness |
|---|---|---|
| 1 | Two writers on one session file: rename lost on stale rewrite; stale rename append empties the context; delete + late append leaves a headerless ghost file | `test/unit/session/tear-trial-session-witnesses.test.ts` (3 cases × 2 rename modes) |
| 2 | `continueRecentSession` rethrows ENOENT when the newest session vanishes between list and load | same file |
| 3 | Checkpoint slimming: a create (`before: null`) marks the path seen, so the first real body is slimmed away | same file |
| 4 | JSONL missing parent silently truncates context. A parent cycle hangs `getEntryPath` forever (probe-verified; not asserted — a synchronous hang cannot fail cleanly in a test) | same file (missing-parent case) |
| 5 | Settings heal: `sampleRate` wrong-type coercion bypasses heal; group spreads persist index junk keys; future `toString` keys dropped by `key in healed` | `test/unit/settings/tear-pbt-settings.test.ts` |
| 6 | ReadMemo: identical-range re-read after external edit returns the stale pointer; `set_properties` never invalidates (subagents unrescued: fresh memo, no modify listener) | `test/unit/vault-tools/tear-trial-readmemo.test.ts` |
| 7 | Skill args: mixed body corrupts currency (`$10` → empty when `$1` also present) | `test/unit/plugins-skills/tear-trial-skill-args.test.ts` |
| 8 | MCP `tools/call` retried method-blind after execution (503/timeout-after-execute) → duplicate remote execution | `test/unit/mcp/tear-trial-mcp-witnesses.test.ts` |
| 9 | MCP `tools/list` pagination: cycling cursor returns silent partial/duplicated list after 20 pages | same file |
| 10 | MCP handshake: first caller's abort signal fails every waiter's handshake | same file |
| 11 | Rejected-field overlap: turn B fails permanently when turn A learns the drop first (two-field learning also eats the whole retry budget, by code reading) | `test/unit/agent/tear-trial-stream-witnesses.test.ts` |
| 12 | Cut stream mid-arguments executes with repair-parsed arguments on openai-compatible/Ollama shapes (`supportsFinishReason: false` + JSON repair). Complete-call execution there is L4 by design and pinned as a decision record | `test/acceptance/tear-trial-cut-stream.test.ts` |
| 13 | SettingsStore listeners observe a value no successful save persisted yet (class contract, src/settings-store.ts:6-9) | `test/tear/settings-store.tear.ts` (masked 62/100 runs; shrunk: save, save, release) |
| 14 | `isPluginInternalPath` is case-sensitive (case variants pass); layered deny limits severity | `test/unit/vault-tools/tear-pbt-vault.test.ts` |
| 15 | Tool-output escape identity breaks for payloads containing the literal placeholder text (needs NUL bytes; exotic) | same file |

From stress-test probes, not implemented as tests: exact-edit edges
(bare `[REDACTED]` throws, same-start tie-break depends on input order,
extra placeholders leak literally into output).

### Clean results (rules hold today)

- Steering conservation tear model (`test/tear/steering.tear.ts`): PASS
  60/60 runs, 600 steps. Full `AgentService` runs under Bun with the
  existing preload (plus a `window` shim). The first shrunk failure in
  this test was a host-contract error (sendPrompt while in flight is
  refused by design), fixed in the host, not in `src/`.
- Properties PASS: line-diff reconstruction + compact window, exact-edit
  partition/span/splice invariants (placeholder-free), tool-output
  identity (minus the placeholder literal), frontmatter scalar round-trip,
  WWW-Authenticate serialize/parse + never-throws, cross-family approval
  ladder vs hand oracle, Stop during retry backoff.
- Tool classification enumeration PASS with `import_document`/`artifact`
  pinned non-mutating. Owner decision pending: they write persistent
  vault files yet escape the global mutating slider and ride in read-only
  subagent tool lists; the self-test oracle disagrees.

### Killed or deferred, with reasons

- All UI tear model tests (transcript order, composer queue, tab drafts,
  approval cards, slash menu): Bun has no DOM and Vitest `ui` already
  covers these deterministically. Tab-draft close-active sequence is the
  one small Vitest gap left.
- Context dedupe model: 545 lines of unit tests already witness the
  claimed bug; a sequence oracle would re-implement the builder.
- Approval controller lifecycle (stop latch in parallel batches, grants,
  late settlement): covered, or production-unreachable (approval cards
  always settle on abort before any new turn).
- Subagent report exactly-once: exhaustively unit-covered; host oracle
  would duplicate the existing fake.
- Undo pending-capture interleavings: prod-unreachable — every undoable
  tool is `executionMode: "sequential"`, slash commands refuse while
  streaming.
- Spend-cap timing: covered including exact-cap boundary; two cheap hand
  tests noted (reply-2 crossing, cap-stranded steer drain assertion).
- Iterative compaction conservation: stress probe passes (usage carry and
  manifest survive second compaction + reload).
- Settings version gate: documented legacy heal; future versions are
  numeric and correctly refused.
- OAuth 3-way refresh flights: composition of tested transitions.
- MCP SSE demux as tear: oracle would invent server semantics.
- Deferred: vault mutating-sequence oracle (host completion ~200 lines;
  build on the ReadMemo host if wanted), `completionAsStream` generated
  completions (private functions; historical shapes pinned), a
  `sumSessionUsage` dispatch+report double-count shape (code reading
  suggests production shapes cannot produce it; `dispatchIds` is computed
  but unused by `sumSessionUsage` — owner may confirm).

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
