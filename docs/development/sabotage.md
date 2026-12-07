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
- **Stale anchor:** `test/verify-sabotage.test.ts` fails when an anchor no longer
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
