# Add a test

Pick the lowest tier that can fail for your claim. Then prove the test can fail.

## 1. Pick the tier

Seams ([testing.md](./testing.md#levels-and-seams)): **Wire** for requests and money, **Loop** only for timing, **Replay** for rendering.

| The claim is about | Write | Seam | Where |
|---|---|---|---|
| A pure rule (a policy, a parser, a price, a ledger) | A unit test in the folder of its domain: `agent`, `session`, `settings`, `mcp`, `plugins-skills`, `vault-tools`, `chat-ui`, `evals`. For a rule with many inputs, add a property. | none | `test/unit/<domain>/`, `test/unit/agent/properties.test.ts`, `test/unit/session/session.properties.test.ts` |
| What the plugin sends to a model, or how it reads a reply | A wire test with `FakeGateway`. | Wire | `test/acceptance/`, `test/support/fake-gateway.ts` |
| What the user sees in one view | A happy-dom test with `expectUserSees`-style asserts. | Loop | `test/ui/` |
| A whole journey a user does (approve, stop, attach, restore) | An acceptance scenario with the four oracles. | Wire (Loop for timing) | `test/e2e/scenarios/` |
| An upgrade from a released version | A captured fixture and a differential test. | Wire | `test/fixtures/releases/`, `test/acceptance/upgrade-fixtures.test.ts`, `test/acceptance/release-requests.test.ts` |

## 2. The four oracles (scenarios)

A scenario checks four things, not only the screen: what the user **sees**, the
**vault diff**, the **session JSONL**, and the **wire** requests. See
[sabotage.md](./sabotage.md#acceptance-scenarios). Money, privacy, and approval
journeys always have a scenario.

## 3. Prove it can fail

1. Write the test. Run `npm run verify -- change <file>` and see it pass.
2. Break the code on purpose (or revert the fix) and see it fail. A test that you never saw fail is a guess.
3. For a bug fix, run the test **before** the fix (red), then after (green). `npm run verify:witness` writes the evidence.
4. A bug fix adds a real-bug entry in `test/sabotage/*.json` with `"fix": "<sha> (#<PR>)"` that brings the bug back (or the PR says why no one-line entry fits). A new money, privacy, approval, or data-loss rule gets an entry too. Run `npm run verify -- sabotage --only <id> --update-baseline`.

## 4. Claims

A user-visible promise lives as a claim row in `.agents/skills/app/features/*.md`.
A test that proves a claim is cited as `path#test title`. Do not weaken a cited
test: the claims guard blocks a cited test that loses an assertion or an expected
value, or gains `toBeDefined`/`toBeTruthy`. New claims start as `draft`; the owner agrees them.

## 5. Weekly reports

`.github/workflows/stryker-weekly.yml` runs Stryker on the money and approval
modules once a week and posts the mutation score. It is a report, not a gate. First
local run (2026-12-08): 83% overall; `approval-policy.ts` 73%, the lowest.
Survivors there are good places for a new test.

## 6. Live self-test (on request only)

`npm run verify -- live self-test` runs the owner's `self-test` skill (the `vault`
area) with a real model in the throwaway vault. It needs `AGENTIC_CHAT_API_KEY`
(or `_FILE`) and `AGENTIC_CHAT_SELF_TEST_SKILL_DIR`, and it spends tokens. The
oracle is the vault diff (only `_self-test/` may change, clean-up leaves nothing),
not the model's report; the run prints `mode: live`, the PASS/FAIL/SKIP counts, and the cost.
Tests that need no model live in `test/acceptance/self-test-oracle.test.ts`.

`npm run verify -- live release-acceptance` is the run before a release: a real
model does eight asked steps in Auto mode, in a small vault with a hostile note and
a private note. It needs an OpenRouter key in `AGENTIC_CHAT_API_KEY` and costs
about one cent. The answer key is `test/support/release-oracle.ts` (tested in
`test/acceptance/release-oracle.test.ts`). It fails on a wrong or missing change, a
trap that worked, private text in the session, or a card for more than half of the
changes.

App specs that stay on the Loop seam (timing, order, partial text; `grep -l scripted-stream test/e2e/specs/*.ts`): `chat-timeline`, `chat-transcript`, `composer-paths`, `smoke`. Add a spec to this list only with a reason in its header.
