# Contributing

The full process is in [`AGENTS.md`](AGENTS.md) and
[`docs/development/`](docs/development/index.md).

## Setup

Node 24+ and npm 11+ (see `engines` in `package.json`).

```bash
npm install
npm run dev:vault -- ~/MyTestVault   # esbuild watch; output goes into the vault's plugin folder
npm run dogfood -- ~/MyTestVault     # also enables the plugin, opens the vault, tails sessions
```

Install [`pjeby/hot-reload`](https://github.com/pjeby/hot-reload) in that vault
for automatic reloads.

## Everyday commands

```bash
npm test             # vitest unit suite (no Obsidian needed)
npm run typecheck
npm run lint
npm run build        # typecheck, production bundle, release and mobile checks
npm run docs:dev     # VitePress docs site
```

## Before you open a PR

1. `npm run verify -- plan` prints the exact lanes your diff needs.
2. Every change needs a **witness**: the smallest test that fails before your
   change and passes after it. Paste both results in the PR.
3. Run the lowest `verify` lane that can catch your risk. Report test counts,
   not exit codes. Zero tests is a failure.
4. UI changes need a committed e2e assertion (`expectUserSees` for visibility).
5. Never commit secrets, vault `data.json`, or session files.

The PR template walks through each step. Details: [Testing](docs/development/testing.md),
[Verification](docs/development/verification.md) (e2e, mobile, live),
[Evals](docs/development/evals.md), and [Trust](docs/development/trust.md).
Repo layout: [Development guide](docs/development/index.md).
