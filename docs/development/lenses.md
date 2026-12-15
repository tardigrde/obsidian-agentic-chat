# Design lenses

Short questions to ask before and during a change. `npm run verify -- plan`
names the lenses that match your diff. A lens is a question, not a gate: answer
it in the PR when it applies, with a test or a run as proof.

## Writes: run twice, crash halfway

Applies to: sessions, settings, the vault index, any file the plugin writes
(`src/session/`, `src/settings*`, `src/vault/`, `src/retrieval/`).

- Run the write twice. Is the result the same as one run?
- Stop it halfway (throw after the first step). Does the next load still work,
  and is no user data lost?
- Two writers at once (two tabs, two devices through sync): who wins, and is
  the loser's data kept?
- Proof: a unit test with the helpers in `test/support/crash-points.ts`.
  `crashAtEveryStep` kills the write at each file operation (no cleanup runs),
  restarts on what is left, and runs your check; `runOnceAndTwice` returns the
  files after one run and after two, for you to compare.

## Failure cases: Stop, reload, race

Applies to: anything a turn runs through (`src/agent/`, `src/tools/`,
`src/session/`, `src/ui/chat-*`, `src/ui/approval-card.ts`).

- Which of these apply: Stop, reload, a second tab, an outside edit of the
  same file, a race between two turns, a gateway error, odd input, a settings
  change mid-turn, unload, offline, the spend cap? The 2026-12-14 hunt found
  most of its bugs in these cases.
- For each one that applies: what must the user see, and what must the vault
  and the saved session hold?
- Proof: a row in `test/unit/agent/hold-points.test.ts`. `makeTurnHarness`
  (`test/support/hold-points.ts`) holds a turn at the stream, the approval
  card or a vault write; you act; `assertTurnInvariants` checks that no turn
  runs, every tool call has one result, a reload shows the same transcript
  and spend, and no vault write started after Stop. Every call that changes vault
  files that the fakes implement is tracked (`TRACKED_WRITES` in the harness: vault,
  `vault.adapter`, binary and `fileManager.trashFile` calls; `fileManager.renameFile`,
  `processFrontMatter` and `adapter.trashSystem` only once the fake app has them),
  once when it starts and once when it ends, so a write that ends after Stop is
  visible (`endedAfterStop`). A write a tracked call's own callback starts later
  counts as part of that call. A file behavior goes in
  `test/support/vault-semantics.ts` (runs on the fakes and on real Obsidian).

## One owner per piece of state

Applies to: a new module-level `Map`, `Set`, array, or object; a new cache.

- Who writes it, and who clears it? A second writer is a bug until proven
  otherwise.
- Is it per vault, per tab, or per plugin load? A plugin reload must start
  clean.
- Proof: an isolation test (two instances do not share it).

## Model the domain

Applies to: a new status flag, mode, or a boolean that pairs with another one.

- Is there a state machine hiding in the flags? Write it as a union of states.
- Which transitions are not allowed? Make them impossible in the type, or test
  that they are refused.

## Boundaries

Applies to: data from the model, a tool argument, MCP, a file on disk,
`data.json`, a network reply.

- Parse and check at the boundary. Inside, trust the type.
- Unknown data is kept, not dropped (the 1.x contract,
  [contract.md](contract.md)).

## Experience first

Applies to: a new UI entry point, a panel, a modal, a settings row
(`src/ui/`, `styles.css`).

- Before code: a throwaway HTML prototype or a sketch the owner can react to.
- After code: an e2e assertion that the user can see and reach it
  (`expectUserSees` in `test/e2e/support/visible.ts`).

## Explain the number

Applies to: a metric, a benchmark, an eval, a performance change.

- Write the expected result before you run it. If the result differs, explain
  why before you ship.

## Interrogate

Applies to: every review finding and every "it works".

- A finding needs a command and its output. No run, no finding.
