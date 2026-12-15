# Pull request

## Why

<!-- The problem and the approach. 1-3 short sentences. -->

<!-- For a fix: the layer that found the defect, one of review, chaos, e2e, unit,
eval, user, ci, dogfood, sabotage. `npm run tests:status -- --digest` counts it. -->
Found by: <layer>

## What changed

<!-- 1-3 short bullets. Name the real symbol or path only when it carries the change. -->

## Scope and blast radius

<!-- What this covers, what it leaves out, and who or what it touches. -->

## Witness and counts

CI writes both into one sticky comment on this PR (`<!-- agentic-chat:numbers -->`):
the test counts of every job and the witness it computed from the diff. Do not
type them here; a typed copy goes stale on the next push.

<!--
Add a witness block only when the sticky comment says CI could not compute the
witness (format: docs/development/trust.md). A pure refactor uses the
no-behavior-change label instead.
-->

What you tested by hand, if anything (free text):

## Verification

```text
npm run verify -- plan
npm run verify -- change <witness>
npm run verify -- check
```

Run them; do not paste their counts here.

## UI evidence

<!-- Required when a command, button, modal, settings row, mode, tab, or panel changes. -->
- E2E assertion: `test/e2e/specs/<spec>.e2e.ts` > `<test name>` (fails without this change)
- Screenshot: attach one image to this PR
- Waiver: <reason when there is no UI change>

## Agent review

<!-- Posted by a reviewer agent that did not write the change, after CI is green. See @verify-pr. -->

The reviewer script posts the verdict (`Verdict`, `Head`, `Reviewer`, `Fast lane`);
do not type it. The `review` check blocks until the first verdict at the head is
PASS or PASS+NOTES.

## Attention

<!-- Anything a reviewer should inspect, or "none". -->

Merge rules: AGENTS.md rule 9.
