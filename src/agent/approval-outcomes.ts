import type { ActionAuditApprovalEvent } from "./action-audit-types";
import type { SessionEntry } from "../session/jsonl";

/**
 * How a tool call's approval settled, as its step row shows it:
 * - `allowed` / `always`: the user allowed it on the card;
 * - `auto`: Auto mode checked it and let it run with no card;
 * - `denied`: the user denied it on the card (with or without a reason);
 * - `stopped`: the turn stopped while the card waited;
 * - `blocked`: a rule blocked it with no card (a per-tool Deny, a private
 *   path, a protected folder, a subagent that cannot ask).
 *
 * A call that was denied, stopped, or blocked never ran, so it is not a
 * failure. One source for the live view and for history replay: both read the
 * session's `action_audit` approval events, so a reload shows the same rows.
 */
export type ApprovalRecord = "allowed" | "always" | "auto" | "denied" | "stopped" | "interrupted" | "blocked";

/** Recorded on the card when the turn stops while it waits. */
export const STOPPED_APPROVAL_REASON = "The turn was stopped before approval.";
/** Recorded on the card when a plugin reload or app close interrupts the wait. */
export const INTERRUPTED_APPROVAL_REASON = "The approval was interrupted by a reload or app close.";

export function isDeclinedRecord(record: ApprovalRecord | undefined): boolean {
  return record === "denied" || record === "stopped" || record === "interrupted" || record === "blocked";
}

/**
 * Fold the approval events of a session into one record per tool call. A
 * call that settings or a chat grant allowed has no record: its row shows nothing extra.
 */
export function approvalRecordsFromEntries(entries: readonly SessionEntry[]): Map<string, ApprovalRecord> {
  const asked = new Set<string>();
  const records = new Map<string, ApprovalRecord>();
  for (const entry of entries) {
    if (entry.type !== "action_audit" || entry.event.category !== "approval" || entry.rewound) continue;
    const event = entry.event;
    const record = recordFor(event, asked.has(event.toolCallId));
    // A decision closes the request: a later call that reuses the id starts fresh.
    if (event.decision === "requested") asked.add(event.toolCallId);
    else asked.delete(event.toolCallId);
    if (record) records.set(event.toolCallId, record);
    // An Auto approval with no badge replaces an older record; a decision this build does not know leaves it.
    else if (event.decision === "auto-approved") records.delete(event.toolCallId);
  }
  return records;
}

function recordFor(event: ActionAuditApprovalEvent, asked: boolean): ApprovalRecord | undefined {
  switch (event.decision) {
    case "approved":
      return event.remember === true ? "always" : "allowed";
    case "auto-approved":
      // With a cause, Auto checked the call but something else let it run.
      return event.auto && !event.auto.cause ? "auto" : undefined;
    case "denied":
      if (event.reason === STOPPED_APPROVAL_REASON) return "stopped";
      if (event.reason === INTERRUPTED_APPROVAL_REASON) return "interrupted";
      return asked ? "denied" : "blocked";
    default:
      return undefined;
  }
}
