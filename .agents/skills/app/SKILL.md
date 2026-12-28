---
name: App
description: Use for any run in the real Obsidian app - a committed e2e spec, a recorded run with video, the generated-vault dogfood, or a chaos explore. Drives the plugin in a throwaway vault, captures evidence, and keeps the feature map honest.
---

# App

The unit layer fakes Obsidian; this skill drives the real app. What to run for
which change: [testing.md](../../../docs/development/testing.md).

## Commands

```bash
npm run verify -- app [spec...] [--mobile] [--dogfood]   # assertions: the verdict
npm run verify -- app --record <scenario> [--live]       # video + keyframes + metrics
npm run verify -- explore --mode fuzz|explore [--live --charter c]   # leads, not proof
```

On Linux every run is on a hidden display, so no window takes the cursor. To
watch one, wrap it: `npm run nested -- <command>`. `--record` and `explore` own
their display already.

| Need | Mode |
|---|---|
| The correct result is known (bug, refactor, UI wiring) | `app <spec>`: a committed spec in `test/e2e/specs/` |
| A multi-tool agent flow over a hostile vault, no model | `app --dogfood` (generated vault, invariant oracle; CI runs it) |
| A clip or metrics for a human (layout, a live turn) | `app --record layout-smoke` or `--record live-chat --live` |
| The correct behavior is unknown | one recorded run with one falsifier, max 3 runs, then promote it to a spec or delete it |
| Several PRs shipped, or breadth before a release | **propose** one `explore --mode explore --live` run to the owner; it runs on request only |

Every run writes `logs/verify/<ts>/run-result.json`: verdict, mode (`scripted`,
`live`), command, counts, cost, and artifact folders. A recorded run that
executes no test, or skips one, fails. `--live` works only for a scenario that
drives a real model (`live-chat`); its cost is not measured (the report says 0).
A used `--out` is refused.

After each acceptance scenario the chat is drawn again and compared with itself,
as a fuzz run does. A difference prints `[screen-check] <scenario>: …` and fails
nothing; the last such line counts the scenarios checked. Read them after a
change to how the chat is drawn.

## Doctor

Before you trust a run:

- The bundle is the one you just built: every mode rebuilds first.
- `verify -- app` and explore runs use a throwaway sandbox vault, never
  `~/MyTestVault` (that one is for `npm run dogfood` by hand). Explore refuses
  any path outside its temp root.
- The reporter header shows a `Session ID` and the Obsidian version.
- A live run needs `AGENTIC_CHAT_API_KEY`; without it the live spec skips. Read
  the counts.

## Drive

| surface | handle |
|---|---|
| open chat | `browser.executeObsidianCommand("agentic-chat:open-chat")` |
| composer | `.agentic-chat-input`, `.agentic-chat-send` |
| transcript | `.agentic-chat-messages`, `.agentic-chat-assistant .agentic-chat-text` |
| tool card | `.agentic-chat-tool`, `.agentic-chat-step-diff-line.is-add` |
| approval | `.agentic-chat-approval`, `button=Allow`, `button=Deny` |
| settings | `test/e2e/support/settings-ui.ts` (settings open in a popout window) |
| vault state | `browser.executeObsidian(...)` |

Use stable handles, not coordinates. Drive the user path, not an internal
setter. Check side effects (note exists, content changed, JSONL written) next to
what is visible. Wait on a state, never on a fixed sleep.

## Evidence

- **UI change:** a committed e2e assertion that fails without the change. For
  "the user can see it", use `expectUserSees` (`test/e2e/support/visible.ts`).
- **Removal:** a `kind: removal` witness, plus the command gone from `/help` and
  the registry, and the feature map row gone or marked removed.
- **Mode:** `scripted` uses the `__AGENTIC_CHAT_E2E_TURNS__` hook; `live` means a
  real model answered. Never present scripted as live.
- A recording is evidence for a human. Do not turn it into a pixel comparison.

## Explore

Explore is a live exploratory run, not a gate. An explorer model reads every
Obsidian window, acts (click, type, command, prompt, resize, reload), and a miner
writes `findings.md` and issue drafts under `logs/chaos/<run>/`. Nothing is
filed: a human reads the drafts.

Two kinds of run:

| run | who acts | cost | use it for |
|---|---|---|---|
| `--mode fuzz [--seed n]` | a seeded random user, offline provider | free, up to 10 min | first: crashes, lost text, writes without a card, broken layout |
| `--mode explore --live --charter c` | a model with a charter | real calls | what needs judgement: wrong or confusing content |

Both run the automatic checks after every step (`scripts/chaos/oracles.ts`) and
end with a scoreboard in `report.md`: steps a minute, plugin controls used, and
functions of `src/` that ran. `coverage.json` lists the files the run did not
reach. `code reached` flat for a while means: try another seed or charter.
A fuzz run also draws the open chat again every third step (it must show what it
showed) and reads each model request: no answer twice, and nothing of the note
it keeps on the ignore list (`Private/`).
It starts with saved conversations (long, compacted, short; the seed picks the
one that opens, one seed in three with full tabs), and attaches notes from the
`@` list. Data the plugin does not know must stay in them. A stub MCP server is
on, so its tool gets loaded, approved, and called. One seed in four runs in the
phone layout (Obsidian's emulation, not a phone).

- Charters: `charters/` next to this file, a path, or plain text. One per
  journey or risk: `composer`, `notes-approvals`, `sessions`, `settings`,
  `commands-skills`, `subagents-context`, `scripts`, `mcp`, `layout`, `mobile`,
  `failure-paths`. `broad` is a shallow pass over every surface, for a quick
  look before a release; run the focused charters for depth.
- The explorer prompt tells every charter to lead with what the user sees and
  to rank findings by user impact (`explorerSystemPrompt`).
- The explorer and miner use the `opencode` CLI by default (`--llm opencode`);
  OpenRouter is the fallback when the CLI is missing (`--llm openrouter`).
  The plugin under test stays on OpenRouter and needs `AGENTIC_CHAT_API_KEY`.
- Parallel runs: build once, start each run a few seconds after the last, and
  pass a separate `--out logs/chaos/<name>` to each. A run keeps its own temp
  vault and X display.
- A run keeps the laptop awake: on Linux it holds a `systemd-inhibit` lock
  (sleep, idle, lid switch) that ends with the run. If the system refuses the
  lock, the run goes on. Set `AGENTIC_CHAT_CHAOS_NO_INHIBIT=1` to turn it off.
- The explorer and the miner share one severity scale (`SEVERITY_SCALE`).
- `--faults` puts a local proxy in front of the plugin's provider. A prompt with
  FAIL503, FLAKY503, FAIL429, BADKEY or FAILNET gets that error. Use it for
  `failure-paths`. `AGENTIC_CHAT_CHAOS_WEB=1` turns web access on.
- A live run sends one small request to the plugin's provider first, and stops
  if it does not answer.
- All charters, three at a time: `npm run chaos:all -- --faults`
  (`--charters a,b`, `--parallel n`).
- Model lock: the plugin, explorer, and miner use `deepseek/deepseek-v4.1-flash`.
- Caps: steps, seconds, calls, tokens. Stop a run with
  `touch logs/chaos/<run>/CANCEL`.
- `--replay <run>` repeats recorded decisions without explorer calls, a fuzz run
  too.
- The miner takes a second look at its own findings against the raw views. A
  refuted one gets no draft.
- Findings are leads: many are false. `npm run chaos:check -- <run folder...>`
  has a read-only worker mark each one against the code.
- Changing the harness itself? Measure it: `npm run chaos:score` plants the bugs
  of `scripts/chaos/score-set.json` one by one and counts which ones a fuzz run
  finds (#837). No model is called. `--only <ids>` runs a few, `--seeds`,
  `--parallel`, `--max-steps` size it, and `report.md` has the table. A change that
  catches more, or the same faster, is an improvement. Never swap a bug out of
  the set to move the number. After such a change also run `--set holdout`, the bugs nothing
  is tuned on: quote its count, and never change the harness to fit its misses.
- The nightly (`chaos-nightly.yml`, `npm run chaos:nightly`) fuzzes new seeds
  on main, replays each new finding, shrinks it and lists it once in the issue
  labeled `chaos-nightly`. It never gates. No model is called. A false alarm
  there means a check needs a fix.
- Check every finding in code or by replay before it becomes work. A real
  finding gets a deterministic test first (unit, replay, or e2e) that fails today.

## Feature map

`features/` maps every user entry point to its code and its proof
([index and proof rules](./features/README.md)). When a change adds, removes, or
changes an entry point, update its row: entry points, proof, status. `check`
runs `scripts/check-feature-map.mjs`, which fails on a missing file or test.

## Gotchas

- **Popout settings.** Capture the display, not a window.
- **Headless lies.** `--ozone-platform=headless` has no accessibility tree; use
  DOM text or `executeObsidian`.
- **Proxy.** Chromedriver stays off the proxy; `config/wdio.conf.mts` strips it.
- **Async saves.** After a settings change, poll the stored value.
- **Scripted turn order.** One tool call uses one turn; a denied call still
  needs its follow-up text turn.
- **Cleanup.** Stop only the instance you started; never kill by process name.
