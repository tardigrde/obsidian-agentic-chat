import { describe, expect, it } from "vitest";
import { approvalRecordsFromEntries, STOPPED_APPROVAL_REASON } from "../../../src/agent/approval-outcomes";
import type { SessionEntry } from "../../../src/session/jsonl";

function audit(toolCallId: string, decision: string, extra: Record<string, unknown> = {}): SessionEntry {
  return {
    type: "action_audit",
    id: `${toolCallId}-${decision}`,
    parentId: null,
    timestamp: "2026-12-02T00:00:00.000Z",
    event: { category: "approval", action: "decision", decision, toolCallId, toolName: "write", touchedFiles: [], timestamp: "2026-12-02T00:00:00.000Z", ...extra },
  } as SessionEntry;
}

describe("approvalRecordsFromEntries", () => {
  it("folds each call's approval events into the record its row shows", () => {
    const records = approvalRecordsFromEntries([
      audit("once", "requested"),
      audit("once", "approved", { remember: false }),
      audit("always", "requested"),
      audit("always", "approved", { remember: true }),
      audit("typed", "requested"),
      audit("typed", "denied", { reason: "not this folder" }),
      audit("stop", "requested"),
      audit("stop", "denied", { reason: STOPPED_APPROVAL_REASON }),
      audit("rule", "denied", { reason: "disabled by your approval settings" }),
      audit("settings", "auto-approved"),
      audit("checked", "auto-approved", { auto: { model: "m" } }),
      audit("overruled", "auto-approved", { auto: { model: "m", cause: "overruled" } }),
    ]);
    expect(Object.fromEntries(records)).toEqual({
      once: "allowed",
      always: "always",
      typed: "denied",
      stop: "stopped",
      rule: "blocked",
      checked: "auto",
    });
  });

  it("a reload or app close shows as interrupted, while old stopped records still read as stopped", () => {
    const records = approvalRecordsFromEntries([
      audit("reload", "requested"),
      audit("reload", "denied", { reason: "The approval was interrupted by a reload or app close." }),
      audit("old-stop", "requested"),
      audit("old-stop", "denied", { reason: STOPPED_APPROVAL_REASON }),
    ]);
    expect(records.get("reload")).toBe("interrupted");
    expect(records.get("old-stop")).toBe("stopped");
  });

  it("a reused call id starts fresh: a later rule block is not read as the user's deny", () => {
    const records = approvalRecordsFromEntries([
      audit("call-1", "requested"),
      audit("call-1", "approved", { remember: false }),
      audit("call-1", "denied", { reason: "disabled by your approval settings" }),
    ]);
    expect(records.get("call-1")).toBe("blocked");
  });

  it("ignores other entries", () => {
    const other = { type: "action_audit", id: "t", parentId: null, timestamp: "x", event: { category: "turn", action: "agent_start", timestamp: "x" } } as SessionEntry;
    expect(approvalRecordsFromEntries([other]).size).toBe(0);
  });
});
