# 0008 — Approvals are inline, deny-by-default, and never silently remembered for skill writes

- Status: Accepted
- Date: 2026-11-22
- Supersedes: the modal approval flow removed in #409
- Amended 2026-11-27: `create_skill` was removed (#447), so its ask/never-remember ladder is gone. A subagent dispatch now honors an explicit per-tool `deny` and never prompts from a child.
- Amended 2026-12-11: the global mutating policy and its read-only mode are gone; the ladder is in [ADR 0017](0017-one-permission-posture.md).

## Decision

Approval is an inline card in its own turn, not a modal; once it settles, the
activity-line step row is the durable record. Stop, abort, or a closed tab
settles a pending card as stopped.

One resolver owns every ladder (ADR 0017): YOLO turns a mutating `ask` into
`allow`, but a per-tool or MCP server row always wins. `create_skill` asks by default; an explicit
per-tool `allow` still applies, but an allow is never remembered silently. A
private path is denied before a card or a checkpoint.

## Why

A modal blocks the composer and Stop, and its disappearance cannot prove which
choice was recorded. A layered gate keeps a global setting from approving what
the user never saw, and a remembered skill allow would outlive the session and
disarm the injection gate.

## Consequences

- `src/agent/approval-policy.ts` stays the single ladder; a new tool family adds
  a query type.
- Keep the UI inline and the private-path deny ahead of the card and checkpoint.
  Tests assert the choice.
- A subagent dispatch asks first when the user set the per-tool `subagent` row
  to Ask (#426 item 1). Without that row, dispatch is delegation and the child's
  own tool calls are gated where they run.

## Links

- `src/agent/approval-policy.ts`
- `src/agent/tool-call-controller.ts` (chat grants: "Allow in this chat")
- `test/e2e/specs/multi-tab-approval.e2e.ts`
