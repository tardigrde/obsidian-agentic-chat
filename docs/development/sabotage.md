# Sabotage

Coverage says a line ran; sabotage says a test noticed when the line was wrong.
`test/sabotage/<area>.json` lists realistic bugs: one exact text replacement in
one `src/` file, with the user harm in `bug` and the claim it breaks in `claim`
(or `NONE`). `npm run verify -- sabotage` applies each one in its own scratch
copy of the working tree, runs the tests related to that `src/` file
(`vitest related`, bail on first failure), and records **caught** (a test
failed), **survived** (all green), or **broken** (a file could not load: fix the
entry). Entries run in parallel (at most 4 workers; `SABOTAGE_WORKERS` sets it).
An entry whose related test set is empty falls back to the full unit suite and
is reported as `full suite: no related tests`. A control run first proves the
full suite is green without any bug.

- **Gate:** `test/sabotage/baseline.json` lists the caught entries. The
  `sabotage.yml` workflow runs the entries whose file the PR changes (not
  required, outside CI so the review starts earlier); a caught entry that now
  survives fails that workflow.
- **Nightly:** `sabotage-nightly.yml` runs the whole corpus every day (03:17 UTC). It never blocks; a drop opens or updates one issue labeled `sabotage-drop`.
- **Stale anchor:** `test/tooling/verify-sabotage.test.ts` fails when an anchor no longer
  matches exactly once. Rewrite the entry for the new code (same bug idea), or
  delete it when the bug can no longer happen, and say why in the PR.
- **A good entry** is a bug a refactor could really add (a prefix match, a
  boundary `>` for `>=`, a fail-open on unknown state, a dropped field), not a
  line that breaks every test.
- **Real bugs:** an entry may have `"fix": "<short sha> (#<PR>)"`: a past bug
  brought back on today's code. `--fixes` runs only those; the report prints
  `real bugs: X/Y caught` apart from `invented: X/Y caught`. Every bug-fix PR adds
  one, or says why no one-line entry fits.

To prove that a new test catches a bug class: add an entry, run
`sabotage --only <id>` (survived), write the test, run it again (caught), then
`sabotage --update-baseline`.

Commands:

```bash
npm run verify -- sabotage                       # the whole corpus against the baseline
npm run verify -- sabotage --only <id,id>        # one or more entries
npm run verify -- sabotage --diff origin/main    # the entries whose file this branch changes (CI)
npm run verify -- sabotage --update-baseline     # keep newly caught entries
npm run verify -- sabotage --fixes               # only the real past bugs
npm run verify -- sabotage --shard 2/6           # one sixth (the nightly run uses six jobs)
```

## Acceptance scenarios

`test/e2e/scenarios/*.scenario.ts` hold the user-level checks that the
sabotage corpus cannot reach with unit tests. A scenario is data plus one
`act` function. The runner (`test/e2e/support/scenario.ts`) resets the app,
serves a fake gateway, runs `act`, then checks four oracles:

| Oracle | Checks | Strict how |
|---|---|---|
| sees | text the transcript shows, and text it must not show | exact text |
| vault | notes created, changed, removed | a change you did not list fails |
| session | message roles, tool results and their error flag, text that must be absent | exact roles |
| wire | request count, text in a request body, text that must not reach the model, tools offered | a leaked string fails |

The pure checks live in `test/support/scenario-oracles.ts` with their own
unit tests, so each oracle is proven to fail on its break. Add a scenario to
the list in `test/e2e/specs/acceptance.e2e.ts` (the first set is in
`scenarios.e2e.ts`; two files let CI put them on two shards). `phone: true` also
runs it in the 390 px pass, `phone: "only"` runs it only there.
