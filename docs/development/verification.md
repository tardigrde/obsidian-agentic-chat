# Verification

Lane internals. Read [testing.md](testing.md) first: it says what to run. Evals:
[evals.md](evals.md); witness and review: [trust.md](trust.md).

Each `npm run verify -- <lane>` run writes `logs/verify/<timestamp>/` with one
log per step, `summary.json`, `summary.md`, and `run-result.json`. It prints one
pass/fail table and a per-tier counts line, and appends one line to
`logs/history.jsonl` in the main worktree. A retired lane name (`fast`, `ci`,
`cloud`, `smoke`, `upgrade`, `e2e`, `dogfood`, `audit`, `all`) exits 2 and names
its replacement.

## Fake green

Check the observation method before you trust the result:

- **Stale bundle.** `main.js` is gitignored but drives every local run. `check`
  builds the production bundle; `app` builds the e2e bundle. Dogfood and probes
  use generated vaults, so check the run id.
- **Silent skip.** Live specs skip without `AGENTIC_CHAT_API_KEY`. Zero passing
  tests proves nothing. Read the counts.
- **Cached state.** Re-enable the plugin, or check its version, first.
- **Proxy noise.** `ERR_NO_SUPPORTED_PROXIES` means Obsidian died early
  ([Proxy](#proxy)).
- **Scripted recording.** Every run result states `mode: live`, `scripted`, or
  `static`. Never present scripted as live.

## Real Obsidian runs

`check`, `app`, `eval`, and dogfood drive a real Obsidian. On Linux each run
starts its own invisible display (Xvfb), so no window takes your cursor and no
desktop is needed. It is a real GUI Obsidian, not `AGENTIC_CHAT_E2E_HEADLESS=1`
(headless has no accessibility tree). Without `xvfb` installed the run says so
and uses your desktop; macOS and Windows always do.

To watch a run:

```bash
npm run nested -- npm run verify -- app smoke                # in one Xephyr window
AGENTIC_CHAT_E2E_HEADED=1 npm run verify -- app smoke        # on your desktop; takes the focus
```

`nested` takes `--display :N` to reuse a running Xephyr and `--screen 390x844`
for a narrow viewport. Probes and chaos own their display.

A sandbox with no display server and no xvfb cannot start Obsidian: run `npm run verify -- check --no-app` there and let CI
run the app jobs. Do not make a UI claim from a run that did not start the real
app; name the CI `e2e` or local run that would prove it. `scripts/run-e2e.ts` starts
the matching `obsidian-launcher` chromedriver on a fixed low localhost port
(`9515`-`9520`) and sets `WDIO_SKIP_DRIVER_SETUP=1`, which avoids `bind() failed`
errors on WSL and behind proxies. If a sandbox blocks nested localhost listeners,
run `app smoke` as a top-level command.

### Proxy

Keep the WDIO/chromedriver localhost control plane off the corporate proxy.
`config/wdio.conf.mts` strips proxy vars from chromedriver and passes a normalized URL
to Obsidian. Chromium wants `scheme://host:port` without a trailing slash. On
`net::ERR_NO_SUPPORTED_PROXIES`, check that first.
Override with `AGENTIC_CHAT_E2E_PROXY_SERVER` and
`AGENTIC_CHAT_E2E_PROXY_BYPASS_LIST`.

Failed app tests write `logs/e2e-artifacts/`: screenshot, console logs, WDIO
metadata, Obsidian UI text, redacted settings, and the latest session JSONL.

### Live specs

Live specs live in `test/e2e/live/` and spend tokens. Run them only to validate
real calls:

```bash
AGENTIC_CHAT_API_KEY=sk-or-... \
AGENTIC_CHAT_BASE_URL=https://openrouter.ai/api/v1 \
AGENTIC_CHAT_MODEL=openrouter/auto \
npm run verify -- live test/e2e/live/openwebui-live.e2e.ts

AGENTIC_CHAT_E2E_MCP_URL=https://mcp.context7.com/mcp npm run verify -- live test/e2e/live/mcp-live.e2e.ts
```

The MCP spec skips when `AGENTIC_CHAT_E2E_MCP_URL` is unset and refuses insecure
endpoints. `AGENTIC_CHAT_E2E_MCP_TOOL` and `AGENTIC_CHAT_E2E_MCP_ARGS_JSON` pick a tool
call; static-header servers also need `AGENTIC_CHAT_E2E_MCP_HEADER_NAME` and
`AGENTIC_CHAT_E2E_MCP_HEADER_VALUE`. Keep `NO_PROXY=localhost,127.0.0.1,::1`.

Run `npm run verify:provider-live` for a provider transport, model settings,
proxy, or request-format change. It requires live credentials and
fails instead of accepting skipped specs. It also runs
`npm run eval:provider-cache-live`, which fails unless a warm request reports
provider cache-read tokens. It accepts `OPENAI_COMPATIBLE_*` or `OPENWEBUI_*`;
`-- --env-file .env` loads a dotenv file without shell-sourcing secrets.

`npm run check:remote-mcp` probes one live remote MCP server. Set
`AGENTIC_CHAT_LIVE_MCP_URL` (https) to print OAuth endpoints, scopes, and PKCE
methods. Add `AGENTIC_CHAT_LIVE_MCP_ACCESS_TOKEN` to verify tool discovery;
`_REFRESH_TOKEN`, `_CLIENT_ID`, and `_TOKEN_ENDPOINT` are optional.

`npm run test:e2e` runs one Obsidian version pair: the pinned release in
`scripts/lib/obsidian-version.mjs`, or `OBSIDIAN_VERSIONS` (for example
`earliest/earliest`). The nightly `Obsidian canary` workflow runs `latest/latest`,
and the script worker spec on an old installer (`latest/1.8.10`: a user keeps the old Electron until they
install Obsidian again); when it goes red on a new release, fix the break and move the pin. The weekly `App on Windows and macOS` workflow runs the app suite on those two systems; it is a report, never a gate. `npm run test:e2e:matrix` runs
`OBSIDIAN_VERSION_MATRIX` sequentially, default `earliest/earliest,latest/latest`.
Live dogfood:
[`live-dogfood.md`](https://github.com/tardigrde/obsidian-agentic-chat/blob/main/docs/development/live-dogfood.md)
(maintainer only).

## Test helpers and exploration

`test/helpers/agent-replay.ts` scripts turns through the real `AgentService`
gates ([evals.md](evals.md#deterministic-replay)). `test/helpers/interleave.ts`
yields seeded turns for two-instance invariants. `test/fixtures/releases/<version>/`
holds upgrade fixtures (`npm run capture:release-fixtures -- <version>`).
Recorded runs and chaos explore are in `@app`.

## Secret handling

The verify and delegate sinks redact each line before they write it: exact values
of env names ending in `_KEY`, `_TOKEN`, `_SECRET`, or `_PASSWORD` (8+
characters), and known key shapes (`sk-or-…`, `oc_sk_…`, `ghp_…`, `github_pat_…`,
`sk-…`). `scripts/redact-log.mjs` is the one implementation.

`npm run check:secrets` scans tracked files and `logs/` (a folder under `logs/` that holds an empty `.secret-scan-skip` file is skipped: use it for third-party clones kept for research), and prints a path and a
count, never a value. `--fix` redacts log files in place, never a tracked file.
`--all-worktrees` scans every worktree's `logs/`; `npm run hooks:install` adds it
as a pre-push hook. The sinks and scanner are guards, not a security boundary.

Open follow-up (defense in depth): keep the live eval key in Obsidian secret
storage, or put a local key-injecting proxy in front of the plugin, so a raw key
never reaches a settings dump or a child `process.env`. The sandbox already
denies `.env` reads and off-allowlist commands. A real key leak into ignored
`logs/` is why the sinks redact.

## CI

| job | runs |
|---|---|
| `ci` | `npm run verify -- check --no-app --coverage` on Node 26 (coverage is an artifact, not a threshold), then `npm run docs:build` |
| `e2e 1/2`, `e2e 2/2` | `verify -- app` split over two runners (`WDIO_SHARD`); shard 1 also runs `verify -- app --prod`, shard 2 `verify -- app --mobile` |
| `e2e` | the required check: green only when both shards passed |
| `dogfood-scripted` | `verify -- app --dogfood` |
| `witness` | the verifier self-test, then the PR's witness block ([trust.md](trust.md)) |
| `review` | the agent verdict at the head ([trust.md](trust.md)); red until it is PASS |

The real-Obsidian jobs run in `ghcr.io/tardigrde/ci-image` (Node, Electron
libraries, Xvfb; built in `tardigrde/images`, pinned by digest, updated by
Renovate). Two Obsidian instances in one machine are not safe, so the suite is
split over runners, not instances. A docs-only diff (`verify -- plan
--app-needed` prints `app=false`: only `docs/`, root Markdown, and skills)
skips their steps; the jobs still report.

`check` runs the unit suite alongside the static checks and joins it before
the builds; a failing step stops it.

Live specs never run in CI. Draft PRs run `ci`, `witness`, and `review`; they
skip `e2e` and `dogfood-scripted`. A
newer push cancels running PR jobs (never on `main`). `ci`, `e2e`, and
`dogfood-scripted` upload their `run-result.json`; `witness` writes one but does
not upload it.
