# Development guide

```bash
npm ci
npm run verify -- check --no-app
```

## Dogfood vault

Use `~/MyTestVault` unless you need another vault. The scripts have no default
vault: pass the path, or set `AGENTIC_CHAT_VAULT`. On a fresh clone, start with
`dev:vault`. `install:local` builds the production bundle first, then copies it
(`--no-build` copies the existing `main.js`). `dev:vault` needs a vault folder
that has a `.obsidian` folder.

```bash
npm run dev:vault -- ~/MyTestVault       # build, install, and watch
npm run install:local -- ~/MyTestVault   # build, then copy
npm run dogfood -- ~/MyTestVault
```

They install under `~/MyTestVault/.obsidian/plugins/agentic-chat/` and create
`.hotreload`; enable `pjeby/hot-reload` for automatic reloads. `dogfood` takes
`--once --no-open --no-tail` for a non-interactive check.

For automatic reloads, install and enable `pjeby/hot-reload` in the same vault.
Without it, reload from DevTools:

```js
await app.plugins.disablePlugin("agentic-chat");
await app.plugins.enablePlugin("agentic-chat");
```

## Providers and environment

OpenWebUI or any OpenAI-compatible gateway: provider `OpenAI-compatible`; base
URL is the gateway base whose `/chat/completions` endpoint is valid (for
OpenWebUI usually `http://localhost:3000/api`); API key is the gateway bearer
token; model is the model id the gateway exposes.

Environment variables are for scripts and live harnesses, not the plugin UI:

```bash
AGENTIC_CHAT_VAULT=~/MyTestVault
OBSIDIAN_VAULT=~/MyTestVault
AGENTIC_CHAT_BASE_URL=https://openrouter.ai/api/v1
AGENTIC_CHAT_API_KEY=...
AGENTIC_CHAT_MODEL=...
```

Never commit the vault's `.obsidian/plugins/agentic-chat/data.json` or
`sessions/`.

## Docs loop

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

## Architecture

[Architecture](./architecture.md): state owners, invariants, gaps.

## Testing

Start with [Testing](./testing.md): tiers, lanes, rules. The first command
for any change is:

```bash
npm run verify -- plan
```

[Tear model tests](./tear.md): any order of events against real code.
[Verification](./verification.md): the lane reference, real-Obsidian runs, the
fake-green list, and CI. [Evals](./evals.md): agent evals. [Trust the
change](./trust.md): witness, agent review, merge protocol. [The 1.x
contract](./contract.md): what is a break, deprecation, the contract gate. [Measuring
the factory](./measure.md): factory stats, the learning loop. [Cloud
agent](./cloud-agent.md): what the pod may and may not do. [Design
lenses](./lenses.md): questions `plan` names for a diff. [Mobile
testing](./mobile-testing.md).

`npm run budgets` measures bundle size, plugin load, drawing a long chat and
searching a large vault, against `config/budgets.json`. It reports and never
gates; the Speed and size budgets workflow runs it on pull requests.

## Comments

Comment policy: [ADR 0007](../adr/0007-comments-are-for-invariants.md).
Decisions live in [ADRs](../adr/).

## Live dogfood

[`docs/development/live-dogfood.md`](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/docs/development/live-dogfood.md):
WebDriver and manual bug sweeps on a real vault, kept out of the public site.
