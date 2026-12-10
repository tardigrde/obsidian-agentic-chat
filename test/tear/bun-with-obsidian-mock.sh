#!/bin/sh
# Tear runs Bun as `bun <cli> ...` and does not load bunfig preloads in
# that mode, and the `obsidian` package ships types only. This wrapper is
# the Bun binary tear calls (TEAR_BUN): it adds the preload that redirects
# the bare `obsidian` import to the mock Vitest uses. Needs `bun` on PATH.
exec bun --preload "$(dirname "$0")/bun-preload.ts" "$@"
