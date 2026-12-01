# Code comments

A comment has no compiler behind it: it goes stale, it grows, and it can make a
hack look intentional. The rule and its reasons are in
[ADR 0007](../adr/0007-comments-are-for-invariants.md).

## What a comment may say

1. A **functional directive** that a tool reads: `@ts-expect-error`,
   `eslint-disable`, `NOSONAR`, coverage ignores, `Stryker disable`,
   `/// <reference>`, or a license attribution. Never count, change, or delete
   these.
2. A **local invariant**: an ordering, race, security, privacy, protocol, or
   compatibility rule that fits in one to three lines. Say what breaks if it is
   broken.

Other comments:

| The comment | What to do |
|---|---|
| Repeats the code, or names a file, symbol, or UI that no longer exists | Delete it |
| Admits a shortcut (`TODO`, "for now", "may be redundant") | Fix the code or file an issue, then delete it |
| Explains a choice that spans more than one module | Write an [ADR](../adr/) |
| Describes a feature | `docs/features/` or `docs/reference/` |

## New comments warn

`npm run lint:comments` compares each changed file with the merge base of
`origin/main` and warns when the file has more comments than at the base. The
same check is the `comment budget (warn)` step in `npm run verify -- check`, and
it never fails CI. Only a net increase warns, so deleting or rewording is free.

```bash
npm run lint:comments -- --base HEAD~3 # another base
npm run lint:comments -- --list        # every file with its count
npm run lint:comments -- --strict      # exit 1 on an increase (local use)
```

## A cleanup pass

One pass is one PR: less prose, not zero comments.

1. List the comments with `npm run lint:comments -- --list`. Use the scanner, not
   `grep`: markers in strings, templates, and regexes are not comments.
2. Read each comment with the code around it: delete a tautology or a stale
   comment, keep an invariant, and file an excuse as an issue first.
3. Run `npm run verify -- plan`, then `npm run verify -- check`.

Do not change behavior in a comment-only PR: a shortcut that a comment hid is a
separate change, with its own witness.

## Gotchas

- **A deleted comment can hide a race.** "Must run before X" is often the only
  record of an ordering rule; no test fails without it.
- **Some scripts scan source text.** They must blank comments first with
  `blankComments` (`scripts/lib/comments.mjs`), or a reworded comment trips them.
- **Empty `catch` and `{}` blocks.** Deleting the only comment in one trips
  `no-empty`; keep a short line on why the error is ignored.
- **Return-value comments are contracts.** "Returns false when already loaded"
  is behavior callers rely on; keep it or move it to a test name.
- **Never edit generated or vendored files**, or `main.js`.
- **Add a row to [docs/adr/index.md](../adr/index.md)** with a new ADR. ADRs are
  append-only: a new one supersedes an old decision.
