# 0016 — Testing v2: three seams, proof at the user level, gates that earn blocking

- Status: Accepted
- Date: 2026-12-09

## Context

A December 2026 review of escaped bugs found weak tests:

- 0 of 57 escaped bugs were found by an existing test.
- 18 of 25 app specs injected a scripted stream in place of the model call.
  Request shaping, retries, usage, and cost never ran in those specs.
- Claim checks proved that a cited test exists. They did not prove that the
  test can fail, or that its assertions are strong.
- 24% of test files tested the tooling itself, not the product.

Green tests and escaped bugs lived side by side. A test that cannot fail is
not proof. A gate that never caught a real bug is not protection.

## Decision

Every test uses one of three named seams (Wire/Loop/Replay), every user
promise has proof at the level the user sees it, every gate has a recorded
catch or is gone.

Testing v2 merged on 2026-12-08, in four parts, on top of track B
(#562–#574):

1. One tracker, a real-bug sabotage corpus, honest docs, fewer gates (#582).
2. The Wire seam in vitest: gateway turn kinds, spend, subagent, and
   compaction tests on the wire, one Loop seam file, a session property
   test (#583).
3. App tests on the wire by default: one helper set, and specs renamed to
   what they cover (#584).
4. A claim-coverage report, and app scenarios for the risk claims (#586).

### Targets and status at merge

Measured status at merge `f2c095ac`:

| # | Target | Status at merge |
|---|---|---|
| V1 | Real bugs stay caught. | 102 sabotage entries, all baseline-caught, 19 with a `fix` field. Caveat: the corpus is ours, so it is a floor, not a measure. The nightly full run is report-only (about 25 minutes). |
| V2 | Money and requests travel through the wire in tests. | The Wire seam runs in vitest (part 2) and app tests use the wire by default (part 3). |
| V3 | Every agreed claim has app proof. Every risk claim has a scenario. | Not met: 85 agreed claims, 65 with app proof, 26 with a scenario, 20 unit-only. Risk claims: 26 of 31 have a scenario. See Deviations. |
| V4 | App tests use the wire by default; at most five specs stay on the Loop seam. | Four specs stay on Loop: `chat-timeline`, `chat-transcript`, `composer-paths`, `smoke`. Each is named, with a reason, in [add-a-test.md](../development/add-a-test.md). |
| V5 | The process is simpler. | One tracker. The proof map and the findings file are deleted. Gates are cut (see below). |
| V6 | A release review finds at most two blockers. | Few checks block, and each one has a recorded catch (see gate policy below). |

### Gate decisions

| Gate | Decision |
|---|---|
| Required checks | Unchanged: `ci`, `e2e`, `witness`, `review`. |
| Proof map | Deleted (14/19 exemptions). |
| Findings file | Deleted. Findings are GitHub issues now (#575–#581). |
| Sabotage, per PR | Kept, not required. It runs the entries for the files a PR changes. |
| Sabotage, nightly | The whole corpus, report-only (about 25 minutes). A drop opens an issue. It blocks nothing. |
| `--history` | Retired. Real-bug sabotage entries with a `fix` field replace it (19 seeded at merge). |
| Stryker, weekly | Kept, report-only. It mutates the money and approval modules. |
| New gates | A new check starts as a report. It may block only after a recorded catch of a real bug (`Found by:` in a merged PR). The owner reviews the list at each release and deletes what caught nothing. |

## Deviations

V3 is not met. 26 of 31 risk claims have a scenario. 20 agreed claims are
unit-only at merge: `TURN-6`, `TURN-8`, `TURN-10`, `TURN-12`, `CMD-6`,
`CMD-7`, `CMD-9`, `CMD-10`, `MCP-1`, `MCP-2`, `MCP-4`, `MCP-6`, `MCP-7`,
`MCP-9`, `SESS-9`, `SET-10`, `SET-12`, `SUB-3`, `SUB-5`, `SUB-9`. The risk
claims without a scenario are `TURN-12`, `SUB-3`, `SUB-5`, `CMD-7`, `MCP-1`.

- `TURN-12` and `SUB-5` cannot go red at app level. The app path sends
  `stream: false`, so it never sends `stream_options`; a gateway that rejects
  that field cannot occur there. The subagent limit is ten at once, but a
  browser allows six open connections per host, so ten held children would
  block the parent request. Both stay at the Wire or unit level.
- `SUB-3`, `CMD-7`, and `MCP-1` stay unit-level until their fixtures exist:
  a read-only explorer subagent, a skill-folder fixture, and a fake MCP
  server.
- The remaining unit-only claims need an owner decision: mark them
  `app: none`, or schedule app proof.
- The `--history` 90% catch target is retired, not proven: 3 caught,
  11 stale.
- The MCP half of `APPR-11` is blocked by G1 in
  `src/agent/approval-policy.ts` (the MCP deny path), tracked in #577.
- `TURN-1` (steer) and `SESS-10` (compaction) have no red-first proof.
  Breaking the code did not turn those scenarios red, so they are guards,
  not witnesses.

Follow-up is tracked in #575, #576, #577, #578, #579, #580, and #581.

## Consequences

- Per-PR sabotage, the nightly sabotage run, and the weekly Stryker run stay
  report-only. A check that has recorded no real-bug catch must not block
  work. It can still warn, and a nightly sabotage drop still opens an issue.
- The seam choice carries the proof obligation: money and requests on Wire,
  timing and order on Loop, rendering of a known run on Replay. See
  [testing.md](../development/testing.md).
- `npm run claims:coverage` is a report, not a gate. It lists the agreed
  claims with app proof, with a scenario, and unit-only, so the gap stays
  visible without blocking unrelated work.
- The next iteration (#588) decides, on a 30-day data window, which
  report-only checks earn blocking, what one app-test authoring model
  replaces the current mix, and whether the Loop seam can retire.

## Links

- [testing.md](../development/testing.md) — levels, seams, and lanes.
- [trust.md](../development/trust.md) — witness, review, and the gate policy.
- [sabotage.md](../development/sabotage.md) — the corpus and the nightly run.
- [add-a-test.md](../development/add-a-test.md) — how to add a test, and the
  specs that stay on the Loop seam.
