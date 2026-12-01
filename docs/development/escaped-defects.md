# Escaped defects

A defect that reaches `main` or a release is a missing test.

```bash
npm run tests:status -- --digest --write-defects
npm run tests:status -- --digest [--since <iso>] [--until <iso>] [--classify]
```

The digest is weekly and local: gate reds of `ci`, `witness`, and `review` by
conclusion, flaky tests, catches per layer; `--classify` splits CI reds by cause
(real, flake, infra, process). It never fails a build.

## Fix PRs by layer

`Found by:` values: `review`, `chaos`, `e2e`, `unit`, `eval`, `user`, `ci`,
`dogfood`.

<!-- generated: defects start -->
| Merged | PR | Fix | Found by |
|---|---|---|---|
| — | — | no fix PR with a `Found by:` line yet | — |
<!-- generated: defects end -->

## When a defect escapes

Reproduce it with the smallest user action, and name the missing assertion, not
the wrong line. Add the regression test first, so it fails on the commit that
shipped the defect. Then put `Found by: <layer>` in the fix PR body and regenerate
the table.
