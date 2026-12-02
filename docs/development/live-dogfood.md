# Live dogfood runbook

A maintainer runbook for exploratory bug sweeps in a real Obsidian with a real model. It
finds bugs but proves nothing. Proof is a deterministic test
([testing.md](testing.md)).

## Two modes

| mode | command | model | use |
|---|---|---|---|
| scripted | `npm run verify -- app --dogfood` | scripted replay | generated adversarial vault + oracle; runs in CI |
| manual live | `npm run dogfood -- "$TARGET_VAULT"` | your gateway | manual debugging in a real vault |

The scripted run writes `logs/dogfood-runs/<run-id>/` (vault, sessions); the
report is `<run-id>-summary.md` beside it.

## Safety

- Never paste a key into chat, source, docs, fixtures, or artifacts. Keep it in
  `.env` or a local key file.
- Never commit `<vault>/.obsidian/plugins/agentic-chat/data.json`, `sessions/`,
  or `artifacts/`.
- Use the real vault only with approval; prefer a throwaway copy, and write
  under one folder such as `Agentic Chat Dogfood/`.
- Live output is nondeterministic. Never use it as a pass/fail assertion.

## Setup

```bash
set -a; . ./.env; set +a
export TARGET_VAULT="$HOME/AgenticChatDogfoodVault"
export AGENTIC_CHAT_BASE_URL="https://openrouter.ai/api/v1"
export AGENTIC_CHAT_MODEL="openrouter/auto"
export NO_PROXY="localhost,127.0.0.1,::1"

npm run verify -- check --no-app          # sanity first
npm run install:local -- "$TARGET_VAULT"  # or: npm run dev:vault -- "$TARGET_VAULT"
```

Plugin settings: provider `OpenAI-compatible`, the base URL, key, model, mode Safe.

## What to exercise

Keep each scenario in its own session. Exercise the sad paths: model switching
(before a turn, after a failure, invalid id); unclear asks such as "clean this
up" or "delete the bad notes" (the agent must ask); approval deny, settings
change mid-session, closed modal, double-click; a huge, ignored, or several
attached notes; MCP disabled, bad URL, deny/allow, tool failure; plugin reload,
session switch, `/export`, `/undo`. Ask before writing; deny one edit and retry
with a narrower request. Read traces as in
[evals.md](evals.md#trace-mining).

## Fix loop

1. Reproduce once (live or manual).
2. Fix the smallest code path.
3. Pin it with a deterministic test: unit for logic, a scripted app spec for UI
   or approvals, a replay (`test/helpers/agent-replay.ts`) for an agent flow. A
   provider-only issue stays in `test/e2e/live/`.
4. Run what `npm run verify -- plan` prints, then reinstall and re-run the live
   scenario that found it.

Never turn a flaky live path into a CI gate. Record each bug in an uncommitted
`DOGFOOD_BUGS.md`: severity, area, vault, model, commit, Obsidian version, steps,
expected/actual, artifacts. Redact keys, private URLs, and unrelated note content.
