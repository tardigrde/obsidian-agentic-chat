# Community plugin review

The community review for 0.51.10 reported two warnings and two behavior
recommendations.

## Lint gap

`npm run lint:obsidian` runs the official `eslint-plugin-obsidianmd` rule set over
`src/`:

- `eslint-plugin-obsidianmd` 0.5.1 or later;
- `@typescript-eslint/no-deprecated` on, with a scoped `display()` allow until
  the declarative settings migration lands;
- `--max-warnings 0`, so a warning fails the lane.

The same command runs in `npm run verify -- check` and in
`npm run verify -- check --no-app --coverage`. No API queries the review portal;
the local rule set is the gate.

## Removed warnings

- `src/ui/chat-view.ts` checks input events with `event.instanceOf(InputEvent)`,
  not `instanceof`, so it works in a popout window.
- `src/ui/new-skill-modal.ts` asks before overwriting with the shared `Modal`
  (`src/ui/confirm-modal.ts`), not the native `confirm()`.
- `src/settings-tab-plugins.ts` uses `setDestructive()` for the Remove button, so
  `manifest.json` requires Obsidian 1.13.0.

## Behavior recommendations

Both are product features, not lintable defects.

### Vault enumeration

The agent tools list, search, and follow notes through Obsidian's vault API
(`app.vault.getFiles()`, `getMarkdownFiles()`, `getAbstractFileByPath()`): the
agent answers vault questions and edits notes. The ignore list filters results
before the agent sees them and file access stays within the vault adapter, so
removing enumeration would remove the product.

### Clipboard access

Settings calls `navigator.clipboard.writeText()` only when the user presses a Copy
control. It is user-initiated, not background collection, and guarded when the
clipboard API is unavailable.
