# Sabotage

Coverage says a line ran; sabotage says a test noticed when the line was wrong.
`test/sabotage/<area>.json` lists realistic bugs: one exact text replacement in
one `src/` file, with the user harm in `bug` and the claim it breaks in `claim`
(or `NONE`). `npm run verify -- sabotage` applies each one in a scratch copy of
the working tree and runs the unit suite: **caught** (a test failed),
**survived** (all green), or **broken** (a file could not load: fix the entry).
A control run first proves the suite is green without any bug.

- **Gate:** `test/sabotage/baseline.json` lists the caught entries. A caught entry
  that survives fails the lane; CI runs the entries whose file the PR changes.
- **Stale anchor:** `test/tooling/verify-sabotage.test.ts` fails when an anchor no longer
  matches exactly once. Rewrite the entry for the new code (same bug idea), or
  delete it when the bug can no longer happen, and say why in the PR.
- **A good entry** is a bug a refactor could really add (a prefix match, a
  boundary `>` for `>=`, a fail-open on unknown state, a dropped field), not a
  line that breaks every test.
- **History:** `--history <range>` reverses each `fix` commit's `src/` change on
  the current tree: the share of real past bugs the suite still catches.

To prove that a new test catches a bug class: add an entry, run
`sabotage --only <id>` (survived), write the test, run it again (caught), then
`sabotage --update-baseline`.

Commands:

```bash
npm run verify -- sabotage                       # the whole corpus against the baseline
npm run verify -- sabotage --only <id,id>        # one or more entries
npm run verify -- sabotage --diff origin/main    # the entries whose file this branch changes (CI)
npm run verify -- sabotage --update-baseline     # keep newly caught entries
npm run verify -- sabotage --history 1.1.0..HEAD # replay real fixes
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
the list in `test/e2e/specs/scenarios.e2e.ts`. `phone: true` also runs it in
the 390 px pass.

## Proof map and findings

- `.agents/skills/app/features/proof-map.json` names, for each of the 19 claims in its `required` list (money, approval, secret, and some privacy and subagent claims; not all), the related sabotage ids (a topic link: the suite catches them, not necessarily the claim's own cited test), or a written exemption. `npm run check:proof-map` (merge gate) fails when an id is not in the corpus or not in `baseline.json` `caught`.
- `test/findings/<release>.json` holds the findings of a release review. Every S1 and S2 finding has a `test` ref that resolves, or a `waived` reason. The release lane runs `scripts/check-findings.mjs`.
- The claims guard treats a cited test that loses an assertion, an expected value, or gains `toBeDefined`/`toBeTruthy` as a violation, not a note.
