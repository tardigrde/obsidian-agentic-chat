# 0014 — Outbound sources are untrusted and bounded

- Status: Accepted
- Date: 2026-11-22

## Decision

Remote content is untrusted, bounded, and judged on our side at the hop where
the bytes are handed on. `fetch_url` rejects non-HTTP(S) and private or loopback
targets, checks hosts against an optional suffix allowlist (empty allows every
public host), and checks the first URL. Obsidian's `requestUrl` follows redirects itself, so a
redirect target is not checked again. Only HTTPS requests through the desktop
proxy return the redirect, and `fetch_url` re-checks each hop of those. Returned text
is capped and wrapped in escaped tool-output markers that mark it as data, not
instructions. MCP endpoints and manifest URLs also reject userinfo and fragments
(`src/utils/host-policy.ts`).

`web_search` runs one request per provider at a time; parallel calls queue.
Private vault rules match paths, tags, and properties, and matched content is
invisible to read, list, search, and mutation.

## Why

Each rule stops a concrete failure: a 429 from
parallel search, a private note leaking through a property rule, or a page
instructing the model to call a tool. A response limit misses a larger extracted article. Redirects through
`requestUrl` are a known limit (see the Security page).

## Consequences

- `src/tools/web-fetch.ts` owns redirect and content-type handling; a new fetcher
  reuses it.
- `src/tools/web-search.ts` owns the per-provider queue;
  `src/vault/private-rules.ts` owns the parser.
- `src/secrets/secret-store.ts` owns the id cap. Never persist a secret value,
  even as an empty string.

## Links

- `src/tools/web-fetch.ts`
- `src/vault/private-rules.ts`
- `src/secrets/secret-store.ts`
