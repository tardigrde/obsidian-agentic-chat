# Testing

What to run. Lane internals: [verification.md](verification.md); evals:
[evals.md](evals.md); witness and review: [trust.md](trust.md). Every test file
is listed in [`test/manifest.json`](../../test/manifest.json).

```bash
npm run verify -- plan        # reads your diff, prints the exact commands, cheapest first
npm run verify -- plan --explain src/ui/chat-view.ts   # why a path needs what it needs
```

`plan` is advisory: never less than `check`; `--run` executes only deterministic steps.

## Levels and seams

| Level (tier) | Runner and folder | Seam | Proves |
|---|---|---|---|
| Static (T0) | `check`: secret scan, typecheck, lint, sonar on changed lines, Obsidian lint, cycles, knip, feature map, manifest, bot config, doc commands, skip rule, css tokens | none | the tree is well formed |
| Unit (T1) | vitest `unit` (`test/unit/<domain>/`, properties), `ui` (happy-dom, `test/ui/`), `tooling` (gate scripts, eval graders: not product tests; product runs skip it) | none, or Loop | a rule: policy, parser, ledger, prefix match |
| Wire (T1) | vitest `unit`, `test/acceptance/` | Wire | what the plugin sends and how it reads the answer |
| App (T2) | real Obsidian: `test/e2e/scenarios/` (default), `test/e2e/specs/`, mobile, scripted dogfood | Wire (default) or Loop | what the user sees, plus vault, session, wire (smoke ≤ 25 s, suite ≤ 110 s) |
| Live (T3) | local, needs a key: `test/e2e/live/`, `test/live/`, evals (canary ≤ 3 min with `--parallel 2`; core ≤ 7 min) | real model | it works with a real model |
| Explore (T4) | chaos explore, recorded runs (`app --record`) | real model | leads, per run |

| Seam | What it replaces | Use it for | Not for |
|---|---|---|---|
| **Wire** (`FakeGateway`) | the model server, at HTTP | request shape, tools, retries, usage, cost, caps, sessions after a turn, privacy of what is sent | partial text on screen while a reply streams |
| **Loop** (`scriptedStreamFn` family, one harness file) | the model call inside the agent loop | timing and order: steering, Stop, queue, abort, partial-text rendering | money, requests, usage |
| **Replay** (`runAgentReplay`) | a whole recorded run | rendering and invariants of a known event list | new behavior |

Tests are hermetic: no network (the offline guard throws), no fixed ports
(`listen(0)`), no real waits (`withFakeClock`). happy-dom has no layout engine, so
sizes and scrolling stay in e2e.

## The lanes

| Lane | Use |
|---|---|
| `plan` | the commands this diff needs |
| `check [--no-app] [--coverage]` | merge gate: T0 + T1 + production build, release bundle boot, smoke on the e2e bundle; `--no-app` without a display |
| `change <file...\|pattern>` | the witness loop: unit files or a `-t` name pattern |
| `app [spec...] [--mobile] [--dogfood] [--prod] [--reuse-bundle]` | real Obsidian, scripted turns; bare names resolve to `test/e2e/specs/<name>.e2e.ts`; `--dogfood` uses the generated vault; `--prod` boots the release bundle |
| `app --record <scenario> [--live]` | a recorded run (video, keyframes, metrics) of `layout-smoke` or `live-chat`; must execute a test |
| `live [spec...]` | real model or MCP calls; local only |
| `eval [args]` | `--canary`, `--suite <name>`, `--runs N`, `--parallel N`; no arguments prints the core plan ([evals.md](evals.md#names)) |
| `explore [--mode explore --live\|--mode fuzz\|--mode smoke]` | chaos explore in a throwaway vault: leads, not proof. `npm run chaos:score` measures the harness itself |
| `sabotage [--only ids] [--diff <base>] [--fixes]` | catch rate of seeded bugs and real past bugs ([sabotage.md](sabotage.md)) |
| `release` | `check --no-app`, full app suite, mobile specs, scripted dogfood |

`npm run check:cycles` (madge, empty allowlist) fails on any import cycle in
`src/` ([layering](architecture.md#layering)). `npm run knip` fails on unused
files and dependencies, unlisted binaries, and unresolved imports.

Every lane run writes `logs/verify/<ts>/summary.json` and `run-result.json`
(verdict, mode, command, counts, cost, artifacts), prints a per-tier counts line,
and appends to `logs/history.jsonl` (not `plan`, not a dry-run `eval`).
`npm run tests:status` shows flaky and slow tests; `npm run logs:prune` dry-runs cleanup.

## What to run, by change

| Change | Commands |
|---|---|
| docs only | `check` (+ `npm run docs:build` for `docs/`) |
| test only | `change <test>`, then `check` |
| one module / logic bug | `change <test>` red then green, then `check` |
| UI (command, panel, row, tab, mode) | `check` + `app <spec>` (+ `app --mobile`) |
| agent, prompt, tool description | `check` + `app --dogfood` + `eval --canary` (live) |
| settings or persisted shape | `check` (upgrade fixtures are unit tests) + `app settings-ui` |
| provider or live path | `change test/acceptance/provider-contract.test.ts` + `app wire`; `live <spec>` |
| `scripts/`, CI, gates | `change <script test>` + `check` |
| dependency or Obsidian upgrade | `check` + `app` (+ eval if the model path changed) |
| big change (new tool, UI entry point, prompt rewrite, 3+ merged PRs) | the above, then **propose** `explore` |
| eval case or baseline | `eval:ab --case <ids>`, then `eval --suite standard --runs 5 --write-baseline` |
| release | `release` + `sabotage` + `eval --suite core` + a real-device mobile smoke (manual); `release.yml` fails while a `release-blocker` issue is open |

No display? Run `check --no-app` and let CI run the app jobs. On
Linux the app lanes run on a hidden display (install `xvfb`); to watch one, see
[Real Obsidian runs](./verification.md#real-obsidian-runs).

New test? See [add-a-test.md](./add-a-test.md).

## Rules and evidence

Rules: [AGENTS.md](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/AGENTS.md#rules);
`check` runs every T0 step. Witness and review: [trust.md](trust.md). Live work cites
`mode: live`, model, and cost.
