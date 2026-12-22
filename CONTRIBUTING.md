# Contributing

The full process is in [`AGENTS.md`](AGENTS.md) and
[`docs/development/`](docs/development/index.md). This page is the short path
for a first change.

## What you need

| Command | Needs |
| --- | --- |
| `npm ci`, `npm run verify -- check --no-app` | git, Node 24+, npm 11+. Nothing else. |
| `npm run verify -- app <spec>` | On Linux: `xvfb` (the run uses a hidden display). The first run downloads Obsidian and chromedriver into `.obsidian-cache` (network needed). |
| `npm run verify -- eval --canary` (or other eval args; bare `eval` only prints the plan) | Your provider key as `AGENTIC_CHAT_API_KEY`, in the environment or in `.env` passed with `--env-file .env`. It drives real Obsidian, so it also needs `xvfb` on Linux. |
| `npm run delegate -- ...` | A local `opencode` install. `work` and `sandbox` also need bubblewrap (`bwrap`); `work` also needs `OPENCODE_GO_API_KEY`, in the environment or in the main checkout's `.env`. Optional: maintainers use it; contributors can skip it. |
| `gh` commands in the docs | The GitHub CLI, logged in. Optional. |

## Setup

You need git and Node 24 with npm 11 (`.nvmrc`; `engines` in `package.json`).
`mise` or `nvm` will pick the version. Then:

```bash
npm ci
npm run verify -- check --no-app   # the merge gate without Obsidian; takes about 3 minutes
```

If that is green, your machine is ready. No Obsidian, vault, or key is needed
for it.

### Run the plugin in Obsidian

The dev scripts have no default vault. Pass a vault path, or set
`AGENTIC_CHAT_VAULT` once:

```bash
npm run dev:vault -- ~/MyTestVault   # esbuild watch; output goes into the vault's plugin folder
npm run dogfood -- ~/MyTestVault     # also enables the plugin, opens the vault, tails sessions
```

Install [`pjeby/hot-reload`](https://github.com/pjeby/hot-reload) in that vault
for automatic reloads.

### Real-app tests (Linux)

`npm run verify -- app` runs the e2e specs in a real Obsidian. On Ubuntu 24.04 or
Debian 13 and newer, install (older releases use the same names without `t64`):

```bash
sudo apt-get install -y xvfb libgtk-3-0t64 libnss3 libgbm1 libasound2t64 libxss1 \
  libxtst6 libxrandr2 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libdrm2 \
  libsecret-1-0 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64
npm run verify -- app   # on a hidden display; no window takes your cursor
```

The chromedriver uses ports 9515 to 9520. If they are taken, set
`E2E_DRIVER_PORT_BASE` to another port.

## Everyday commands

```bash
npm test             # vitest unit suite (no Obsidian needed)
npm run typecheck
npm run lint
npm run build        # typecheck, production bundle, release and mobile checks
npm run docs:dev     # VitePress docs site
npm run factory:status   # open PRs: checks, review threads, who acts next
```

## Before you open a PR

1. `npm run verify -- plan` prints the exact lanes your diff needs.
2. Every change to `src/` needs a **witness**: the smallest test that fails
   before your change and passes after it. CI computes the
   witness; write a block only to override it ([trust.md](docs/development/trust.md)).
3. Run the lowest `verify` lane that can catch your risk. Zero tests or all
   skipped is a failure. Do not paste test counts in the PR body; the review
   verdict carries them.
4. UI changes need a committed e2e assertion (`expectUserSees` for visibility).
5. Never commit secrets, vault `data.json`, or session files.

The PR template walks through each step.

## Review

A PR that changes `src/` gets a review verdict from an agent reviewer. The
review finds real defects, so expect comments. Blocking findings appear as inline
threads; non-blocking notes appear in one summary comment and go into the
notes list; fix them in this PR or a follow-up PR. Answer each inline thread with one of:
`Fixed in <sha>: <what changed>`, `Not a bug: <why>`, or
`Partly fixed in <sha>: <what>; the rest is not worth it: <why>`, then resolve
the thread. A PR with an open thread cannot merge. The CI reviewer starts after a green `CI` (AGENTS.md rule 8); a first-time
contributor's PR is reviewed by the owner.

Details: [Testing](docs/development/testing.md),
[Verification](docs/development/verification.md) (e2e, mobile, live),
[Evals](docs/development/evals.md), and [Trust](docs/development/trust.md).
Repo layout: [Development guide](docs/development/index.md).
