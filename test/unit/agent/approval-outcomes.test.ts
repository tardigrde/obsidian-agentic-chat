import { describe, expect, it } from "vitest";
import { approvalRecordsFromEntries, STOPPED_APPROVAL_REASON } from "../../../src/agent/approval-outcomes";
import { deniedReasons } from "../../../src/agent/auto-history";
import type { SessionEntry } from "../../../src/session/jsonl";
import { sideUsageOnBranch } from "../../../src/session/session-entry-log";
import { buildRewrittenEntries } from "../../../src/session/session-rewrite";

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

  it("keeps the known record of a call when a newer version wrote a decision this one does not know", () => {
    const records = approvalRecordsFromEntries([audit("call-1", "requested"), audit("call-1", "approved"), audit("call-1", "expired-by-policy")]);
    expect(records.get("call-1")).toBe("allowed");
    const replaced = approvalRecordsFromEntries([audit("call-1", "denied"), audit("call-1", "auto-approved")]);
    expect(replaced.has("call-1")).toBe(false);
  });

  it("a reused call id starts fresh: a later rule block is not read as the user's deny", () => {
    const records = approvalRecordsFromEntries([
      audit("call-1", "requested"),
      audit("call-1", "approved", { remember: false }),
      audit("call-1", "denied", { reason: "disabled by your approval settings" }),
    ]);
    expect(records.get("call-1")).toBe("blocked");
  });

  it("clears a stale record when a reused call id later settles without a badge, and skips rewound entries", () => {
    const rewound = { ...audit("rewound-call", "denied", { reason: "nope" }), rewound: true } as SessionEntry;
    const records = approvalRecordsFromEntries([
      rewound,
      audit("call-1", "auto-approved", { auto: { model: "m" } }),
      audit("call-1", "auto-approved"),
    ]);
    expect(records.has("rewound-call")).toBe(false);
    expect(records.has("call-1")).toBe(false);
  });

  it("ignores other entries", () => {
    const other = { type: "action_audit", id: "t", parentId: null, timestamp: "x", event: { category: "turn", action: "agent_start", timestamp: "x" } } as SessionEntry;
    expect(approvalRecordsFromEntries([other]).size).toBe(0);
  });

  it("rewinding marks cut approval audit entries rewound while preserving Auto spend", () => {
    const header = { type: "session", version: 1, id: "sess-1", timestamp: "2026-12-02T00:00:00.000Z", cwd: "/vault" } as Extract<SessionEntry, { type: "session" }>;
    const u1 = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-02T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } } as Extract<SessionEntry, { type: "message" }>;
    const u2 = { type: "message", id: "u2", parentId: "u1", timestamp: "2026-12-02T00:00:02.000Z", message: { role: "user", content: "second", timestamp: 2 } } as Extract<SessionEntry, { type: "message" }>;
    const req = { ...audit("call-cut", "requested"), id: "a1", parentId: "u2" } as SessionEntry;
    const den = { ...audit("call-cut", "denied", { reason: "not now", auto: { model: "m", costUsd: 0.04 } }), id: "a2", parentId: "a1" } as SessionEntry;
    const entries: SessionEntry[] = [header, u1, u2, req, den];

    const { rebuilt, parentId } = buildRewrittenEntries({
      header,
      entries,
      leafId: "a2",
      context: { messages: [u1.message, u2.message], thinkingLevel: "off", model: null },
      lastCompaction: undefined,
      preserved: [],
      sessionName: undefined,
      tabLabel: undefined,
      messages: [u1.message],
      rewindTo: 1,
      pendingToKeep: () => [],
    });

    expect(approvalRecordsFromEntries(rebuilt).has("call-cut")).toBe(false);
    expect(deniedReasons(rebuilt, parentId).all.has("call-cut")).toBe(false);
    const sideCost = sideUsageOnBranch(rebuilt, parentId).reduce((sum, u) => sum + u.cost.total, 0);
    expect(sideCost).toBeCloseTo(0.04, 6);
  });
});
