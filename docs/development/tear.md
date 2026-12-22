# Tear model tests

[Tear](https://github.com/anomalyco/tear) runs seeded sequences of actions
against real code, checks invariants after each step, shrinks a failure to the
shortest sequence, and prints a replay token. Use it for bugs that depend on the
order of events. CI runs it in the `tear` job (a required check).

```bash
npm run test:tear                      # every model in test/tear/
npm run test:tear -- session           # one model
npm run test:tear -- session --replay <token>
npm run test:tear -- session --plant-bug   # must fail: proves the model can catch
```

You need Bun 1.4.5 on PATH (`mise use bun@1.4.5`, or see bun.sh).

## Models

| Model | Invariant |
|---|---|
| `approval` | no call runs without its policy, answer or grant; Stop ends the turn; `/undo` reverts only the latest change |
| `script-run` | a script's calls run only with their policy, card or grant; a run ends once, as what ended it, and leaves no worker, timer or open call |
| `session` | appends, rewrites, compaction, crash and a second instance keep side entries and the transcript |
| `session-concurrent` | overlapping appends keep one chain |
| `settings-store` | listeners see saves in order (one known gap is masked: notify before persist); at rest the last write holds what memory holds, also after an outside edit |
| `steering` | every sent or steered text ends in exactly one place |
| `rewind` | sends, answers, rewinds, reloads from the file and swaps keep the transcript equal to a plain list |
| `usage-rewind` | sends, answers, compactions, rewinds and reloads never lower the session's billed total, and a rewind or reload never raises it |
| `report-delivery` | streaming, stops, session swaps, resets and user messages put every child report in exactly one place and start a turn only when the rule says |
| `oauth-callback` | a browser callback reaches only the open receiver bound to its state, once; waits resolve with exactly that callback |

## Write a model

Copy the shape of `test/tear/session.tear.ts`. Keep the state small, and check
it after every step. Use synthetic text only: replay tokens record the steps.
The `obsidian` package ships types only, so `test/tear/bun-preload.ts` maps it
to the test mock.
