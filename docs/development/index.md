# Development guide

```bash
npm install
npm run dev
```

## Dogfood vault

Use `~/MyTestVault` unless you need another vault. On a fresh clone, start with
`dev:vault`. `install:local` copies an existing `main.js`, so run `npm run build`
first.

```bash
npm run dev:vault -- ~/MyTestVault       # build, install, and watch
npm run install:local -- ~/MyTestVault   # copy an existing main.js
npm run dogfood -- ~/MyTestVault
```

They install under `~/MyTestVault/.obsidian/plugins/agentic-chat/` and create
`.hotreload`; enable `pjeby/hot-reload` for automatic reloads. `dogfood` takes
`--once --no-open --no-tail` for a non-interactive check.

## Docs loop

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

## Architecture

[Architecture](./architecture.md): state owners, invariants, gaps.

## Testing

Start with [Testing](./testing.md): tiers, eight lanes, rules. The first command
for any change is:

```bash
npm run verify -- plan
```

[Verification](./verification.md): the lane reference, real-Obsidian runs, the
fake-green list, and CI. [Evals](./evals.md): agent evals. [Trust the
change](./trust.md): witness, agent review, merge protocol. [The 1.x
contract](./contract.md): what is a break, deprecation, the contract gate. [Measuring
the factory](./measure.md): factory stats and the replay benchmark. [Mobile
testing](./mobile-testing.md), [Mutation testing](./mutation.md), [Community
plugin review](./community-review.md).

## Comments

[Code comments](./comments.md): policy, cleanup, `npm run lint:comments`.
Decisions live in [ADRs](../adr/).

## Live dogfood

[`docs/development/live-dogfood.md`](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/docs/development/live-dogfood.md):
WebDriver and manual bug sweeps on a real vault, kept out of the public site.
