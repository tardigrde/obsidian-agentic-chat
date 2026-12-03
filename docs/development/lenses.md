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
