# Decision records

An ADR records a choice that is expensive to reverse or easy to break by
accident. Comments are for local invariants; see
[ADR 0007](./0007-comments-are-for-invariants.md).

| # | Decision |
|---|---|
| [0001](0001-keep-pi-runtime.md) | Keep pi as the agent runtime |
| [0002](0002-do-not-merge-tools.md) | Do not merge granular tools |
| [0003](0003-remove-plan-mode.md) | Remove plan mode |
| [0004](0004-no-memory-v2.md) | Do not merge memory v2 |
| [0005](0005-remove-working-directories.md) | Remove working directories |
| [0006](0006-consolidate-tools-and-defer-loading.md) | Consolidate tools, defer rarely used ones |
| [0007](0007-comments-are-for-invariants.md) | Comments are for invariants; decisions live in ADRs |
| [0008](0008-approvals-are-inline-and-deny-by-default.md) | Approvals are inline and deny-by-default |
| [0009](0009-transcript-order-is-the-contract.md) | Transcript order is the contract |
| [0010](0010-prompt-context-boundaries.md) | Prompt context is escaped, deduped, and never private |
| [0011](0011-one-session-per-tab-and-two-generations.md) | One session per tab, two generations |
| [0012](0012-runs-are-bounded-by-stop-guard-and-spend.md) | Runs are bounded by Stop, the loop guard, and spend |
| [0013](0013-plugin-packages-are-data.md) | Plugin packages are data; MCP servers start disabled |
| [0014](0014-outbound-sources-are-untrusted.md) | Outbound sources are untrusted and checked before the first request |
| [0015](0015-model-catalog-and-pricing-are-advisory.md) | The model catalog and pricing are advisory |
| [0016](0016-testing-v2.md) | Testing v2: three seams, proof at the user level, gates that earn blocking |
| [0017](0017-one-permission-posture.md) | One permission posture: Safe/YOLO and the rows, no global policy |
| [0018](0018-experimental-features-are-outside-the-contract.md) | Experimental features are opt-in and outside the 1.x contract |
| [0019](0019-scripts-orchestrate-tools-with-one-approval.md) | Scripts orchestrate read-only tools with one approval per run (opt-in experiment) |
| [0020](0020-auto-mode-asks-a-decision-model.md) | Auto mode asks a decision model before it shows a card (opt-in experiment) |
| [0021](0021-scripts-plan-changes-and-ask-once.md) | Scripts plan their vault changes and ask once (opt-in experiment) |
