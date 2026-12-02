# Testing

What to run. Lane internals: [verification.md](verification.md); evals:
[evals.md](evals.md); witness and review: [trust.md](trust.md). Every test file
is listed in [`test/manifest.json`](../../test/manifest.json).

```bash
npm run verify -- plan        # reads your diff, prints the exact commands, cheapest first
npm run verify -- plan --explain src/ui/chat-view.ts   # why a path needs what it needs
```

`plan` is advisory. It never plans less than `check`, marks live steps, and
`--run` executes only the deterministic ones.

## Tiers

| Tier | What | Where | Budget |
|---|---|---|---|
| T0 static | secret scan, typecheck (src, e2e, scripts), lint, comment budget (warn), Obsidian lint, cycles, knip, feature map, manifest, dependency bot config, doc commands, skip rule, css tokens | `check`, CI | ≤ 30 s |
| T1 hermetic logic | vitest by domain group (`unit`, no DOM), happy-dom rendering (`ui`, `test/ui/`), witness self-test | `check`, CI | ≤ 30 s |
| T2 hermetic real app | real Obsidian with scripted turns: smoke, app specs, mobile, scripted dogfood | `check` (smoke), CI (rest) | smoke ≤ 25 s, suite ≤ 110 s |
| T3 live | live specs (`test/e2e/live/`, `test/live/`), evals (canary, core, regression) | local only, needs a key | canary ≤ 3 min with `--parallel 2`; core ≤ 7 min |
| T4 exploration | chaos explore, recorded runs (`app --record`) | local, on request | per run |

## The eight lanes

| Lane | Use |
|---|---|
| `plan` | the commands this diff needs |
| `check [--no-app] [--coverage]` | merge gate: T0 + T1 + production build, release bundle boot, smoke on the e2e bundle; `--no-app` without a display |
| `change <file...\|pattern>` | the witness loop: unit files or a `-t` name pattern |
| `app [spec...] [--mobile] [--dogfood] [--prod] [--reuse-bundle]` | real Obsidian, scripted turns; bare names resolve to `test/e2e/specs/<name>.e2e.ts`; `--dogfood` uses the generated vault; `--prod` boots the release bundle |
| `app --record <scenario> [--live]` | a recorded run (video, keyframes, metrics) of `layout-smoke` or `live-chat`; must execute a test |
| `live [spec...]` | real model or MCP calls; local only |
| `eval [args]` | `--canary`, `--suite core\|regression`, `--runs N`, `--parallel N`; no arguments prints the core plan ([evals.md](evals.md#names)) |
| `explore [--mode explore --live\|--mode smoke]` | chaos explore in a throwaway vault: leads, not proof |
| `release` | `check --no-app`, full app suite, mobile specs, scripted dogfood |

`npm run check:cycles` uses madge with an empty allowlist: any import cycle in
`src/` fails. Move a shared type or helper to a neutral module. Layering is in
[architecture.md](architecture.md#layering). `knip` fails on unused files,
dependencies, unlisted binaries, and unresolved imports; export/type/duplicate
checks are off because the exports are internal. `npm run knip` runs it locally.

Every lane run writes `logs/verify/<ts>/summary.json` and `run-result.json`
(verdict, mode, command, counts, cost, artifacts), prints a per-tier counts line,
and appends one line to `logs/history.jsonl`. The `plan` lane and a dry-run
`eval` do not append. `npm run tests:status` shows flaky and slower tests;
`npm run logs:prune` dry-runs log cleanup (`-- --apply` deletes).

## What to run, by change

| Change | Commands |
|---|---|
| docs only | `check` (+ `npm run docs:build` for `docs/`) |
| test only | `change <test>`, then `check` |
| one module / logic bug | `change <test>` red then green, then `check` |
| UI (command, panel, row, tab, mode) | `check` + `app <spec>` (+ `app --mobile`) |
| agent, prompt, tool description | `check` + `app --dogfood` + `eval --canary` (live); a `Signal` needs `eval:ab` |
| settings or persisted shape | `check` (upgrade fixtures are unit tests) + `app settings-ui` |
| provider or live path | `live <spec>` |
| `scripts/`, CI, gates | `change <script test>` + `check` |
| dependency or Obsidian upgrade | `check` + `app` (+ eval if the model path changed) |
| big change (new tool, UI entry point, prompt rewrite, 3+ merged PRs) | the above, then **propose** `explore` |
| eval case or baseline | `eval:ab --case <ids>`, then `eval --suite core --runs 3 --write-baseline` |
| release | `release` + `eval --suite core` + a real-device mobile smoke (manual) |

No display? Run `check --no-app` and let CI run the app jobs. On a desktop, run
headed lanes on a nested display: `npm run nested -- npm run verify -- app smoke`.

## Rules

The eight rules are in [trust.md](trust.md#the-eight-rules). `check` enforces
the skip rule and the manifest.

## Factory flow

One change is one PR (`@ship-change`); several PRs are the factory (`@factory`).
The lead implements and fixes; delegates only review and research; the owner
merges.

| Step | Command |
|---|---|
| map, list behaviors and tests, split into few PRs | read code; one line per PR in `NEXT.md` |
| research | `npm run delegate -- research <name> "<question>"` |
| one worktree per PR | `npm run worktree:new -- <name>` |
| plan, witness, change, verify | `npm run verify -- plan`, then what it prints |
| open and mark ready (a draft gets no `e2e` or OpenCode finder) | `gh pr create` with the template; then `gh pr ready <pr>` |
| review after `ci` and `e2e`; waits for the finder | `npm run delegate -- review <pr> <name> "<focus>"` |
| fix confirmed findings; review again at the new head | push, then review |
| merge | only after the owner writes "merge" |
| after a big change or 3+ merged PRs | **propose** `npm run verify -- explore --mode explore --live` |
| clean up | `npm run worktree:cleanup -- --dry-run`, then `--apply` |

## Evidence

The full rules are in [trust.md](trust.md). The witness is red before and green
after, with counts. A source may be in `src/` or `scripts/`, and may be a file the
PR deletes; a pure deletion uses `kind: removal` with `gone:` and `absent:`.
UI needs a committed e2e assertion that fails without the change, plus one
screenshot. Live work cites `mode: live`, model, and cost.

## Hermetic T1

No network (the offline guard throws on a non-loopback host), no fixed ports
(`listen(0)`), no real waits (`withFakeClock`), one fake DOM (happy-dom), and one
fake adapter (`test/support/fake-adapter.ts`). `test/ui/` runs the real view and
`AgentService` with a scripted model. happy-dom has no layout engine, so sizes
and scrolling stay in e2e. Coverage and mutation are advisory; `npm run mutation`
runs weekly locally ([mutation.md](mutation.md)).
