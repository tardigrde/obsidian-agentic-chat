# Worktrees

One task, one branch, one worktree, with one writer.

## Create

```bash
npm run worktree:new -- fix-settings
```

This runs `git worktree add -b wt/fix-settings` from `main` at
`<repo-parent>/<repo-name>-worktrees/fix-settings`. Then it links each
`config/worktree-links` entry from the main checkout: `node_modules`,
`.obsidian-cache`, `.env`, `.env.local`. `.env` is symlinked, never copied.
`node_modules` is linked, so it does not run `npm ci`; if a package named in the
new worktree's `package.json` is missing from the main `node_modules` or has
another version than the lockfile says, `node_modules` is not linked and reported
under `skipped` with `npm ci --ignore-scripts` as the fix. `--base`, `--path`,
`--branch`, and `--json` set other values.

## Run env-dependent commands

```bash
npm run worktree:env -- node scripts/verify-provider-live.mjs
npm run worktree:env -- --env-file .env.local npm run test:live
```

`env` loads `.env` with `scripts/live-env.mjs`. Exported variables win, and
values are never printed. Without `.env`, the command prints a warning and uses
the current environment.

## Clean up

```bash
npm run worktree:cleanup -- --dry-run   # default
npm run worktree:cleanup -- --apply
```

| bucket | meaning |
|---|---|
| `hold-wip` | tracked uncommitted changes |
| `hold-scratch` | untracked non-ignored files |
| `hold-open-pr` | open or draft PR |
| `recent` | newest file mtime within 3 days |
| `safe` | clean and merged into base, or a merged PR |
| `review` | clean, not merged, no PR, or a closed but unmerged PR |

`--apply` removes only `safe` worktrees. The other buckets need a human
decision. `--force` is human-only: it prints every path before removal, then
removes unsafe worktrees too. Removal removes the symlinks, runs `git worktree
remove`, `rm -rf` if ignored artifacts keep it alive, then `git worktree prune`.
Branch refs survive; committed work is not lost.
Uncommitted work is never deleted without `--force`.

## Secrets

`config/worktree-links` holds names, not values. `.env` is ignored by git.
Never copy `.env` into a worktree or commit it.

Bucket idea: pstack's `worktree-cleanup` by Lauren Tan (MIT).
