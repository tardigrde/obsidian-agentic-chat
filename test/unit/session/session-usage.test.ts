import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSummaryMessage } from "../../../src/agent/compaction";
import { collectDroppedUsage, subagentDetailsUsage, sumSessionUsage } from "../../../src/agent/session-usage";
import { subagentReportMessage } from "../../../src/agent/subagent-reports";
import { sideUsageOnBranch } from "../../../src/session/session-entry-log";
import { emptyUsage, fromChildUsage, toChildUsage } from "../../../src/agent/usage";
import { buildSessionContext, createSessionHeader, type SessionEntry } from "../../../src/session/jsonl";

function usage(totalTokens: number, costTotal = 0) {
  return {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
  };
}

function assistant(totalTokens: number, costTotal = 0): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "openrouter",
    model: "test/model",
    usage: usage(totalTokens, costTotal),
    stopReason: "stop",
    timestamp: 1,
  };
}

describe("sumSessionUsage", () => {
  it("sums assistant turns, compacted dropped turns, and child agent usage", () => {
    const summary = buildSummaryMessage("summary", 1, usage(30, 0.03));
    const total = sumSessionUsage([assistant(10, 0.01), summary, assistant(20, 0.02)], usage(5, 0.005));

    expect(total.totalTokens).toBe(65);
    expect(total.cost.total).toBeCloseTo(0.065, 6);
  });

  it("does not count the messages a compaction replaced", () => {
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault"),
      { type: "message", id: "m1", parentId: null, timestamp: "t", message: assistant(100, 0.1) },
      { type: "message", id: "m2", parentId: "m1", timestamp: "t", message: { role: "user", content: [{ type: "text", text: "two" }], timestamp: 1 } as AgentMessage },
      { type: "message", id: "m3", parentId: "m2", timestamp: "t", message: assistant(20, 0.02) },
      {
        type: "compaction",
        id: "c1",
        parentId: "m3",
        timestamp: "t",
        summary: buildSummaryMessage("summary", 1, usage(30, 0.03)),
        firstKeptEntryId: "m2",
      },
      { type: "message", id: "m4", parentId: "c1", timestamp: "t", message: assistant(5, 0.005) },
    ];

    // The summary carries the dropped turn's 30 tokens; the kept 20 and later
    // 5 count once. The replaced 100 must not be added again from the file.
    expect(sumSessionUsage(buildSessionContext(entries).messages).totalTokens).toBe(55);
  });

  it("sums reasoning tokens across turns and compacted usage, and leaves them unknown when no turn reports them (#627)", () => {
    const withReasoning = (totalTokens: number, reasoning: number): AgentMessage => {
      const message = assistant(totalTokens);
      return { ...message, usage: { ...usage(totalTokens), reasoning } } as AgentMessage;
    };
    const summary = buildSummaryMessage("summary", 1, { ...usage(30), reasoning: 12 });

    expect(sumSessionUsage([withReasoning(10, 4), summary, assistant(20), withReasoning(5, 0)]).reasoning).toBe(16);
    expect(sumSessionUsage([assistant(10), assistant(20)]).reasoning).toBeUndefined();
    // A reported zero is known, not unknown.
    expect(sumSessionUsage([withReasoning(5, 0)]).reasoning).toBe(0);
    // Compaction carries the dropped turns' reasoning, and an earlier summary's, onto the new summary.
    expect(collectDroppedUsage([withReasoning(10, 4), withReasoning(10, 6), summary]).reasoning).toBe(22);
  });

  it("does not mutate the supplied child usage object", () => {
    const child = usage(7, 0.007);
    const before = JSON.stringify(child);
    const total = sumSessionUsage([assistant(3, 0.003)], child);

    expect(total.totalTokens).toBe(10);
    expect(JSON.stringify(child)).toBe(before);
  });

  it("returns zero usage when the transcript has no usage-bearing messages", () => {
    const total = sumSessionUsage([{ role: "user", content: "hello", timestamp: 1 }], emptyUsage());
    expect(total).toEqual(emptyUsage());
  });

  const hostile = (usage: unknown): AgentMessage =>
    ({ role: "assistant", content: [], usage, stopReason: "stop" }) as unknown as AgentMessage;

  it("string token and cost fields in stored assistant usage count as zero, not as text", () => {
    // Session JSONL is read back without validation (a newer build, a sync
    // from another device, a hand edit). One string cost turns the running
    // total into concatenated text: no longer a number, so no cap
    // comparison against it can ever fire again.
    const total = sumSessionUsage([
      hostile({ input: "400", output: "100", cacheRead: 0, cacheWrite: 0, totalTokens: "500", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: "0.5" } }),
      hostile({ input: 400, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: "0.25" } }),
    ]);

    expect(typeof total.cost.total).toBe("number");
    expect(total.cost.total).toBe(0);
    expect(total.input).toBe(400);
    expect(total.totalTokens).toBe(500);
  });

  it("negative stored usage never cancels real spend", () => {
    const total = sumSessionUsage([
      hostile({ input: 10, output: 10, cacheRead: 1, cacheWrite: 1, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 } }),
      hostile({ input: -5, output: "100", cacheRead: "7", cacheWrite: -1, totalTokens: -1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: -0.015 } }),
    ]);

    expect(total).toMatchObject({ input: 10, output: 10, cacheRead: 1, cacheWrite: 1, totalTokens: 20 });
    expect(total.cost.total).toBeCloseTo(0.02, 9);
  });

  it("a negative stored reasoning count does not cancel a real one", () => {
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    expect(sumSessionUsage([hostile({ ...zero, reasoning: 100 }), hostile({ ...zero, reasoning: -40 })]).reasoning).toBe(100);
  });

  it("non-finite token fields in stored assistant usage count as zero and valid cost still counts", () => {
    const total = sumSessionUsage([
      hostile({ input: Infinity, output: NaN, cacheRead: 0, cacheWrite: 0, totalTokens: Infinity, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } }),
    ]);

    expect(Number.isFinite(total.input)).toBe(true);
    expect(total.cost.total).toBeCloseTo(0.5, 9);
  });
});

describe("child agent usage in the conversation total", () => {
  const dispatch = (usage: Record<string, unknown>): AgentMessage =>
    ({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "subagent",
      content: [{ type: "text", text: "ok" }],
      details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: "done", usage }] },
      isError: false,
      timestamp: 1,
    }) as AgentMessage;

  it("counts a settled child's reasoning tokens, and ignores a malformed stored value (#627)", () => {
    expect(sumSessionUsage([dispatch({ input: 100, output: 50, totalTokens: 150, costUsd: 0.01, reasoning: 40 })]).reasoning).toBe(40);
    expect(sumSessionUsage([dispatch({ input: 100, output: 50, totalTokens: 150, costUsd: 0.01, reasoning: null })]).reasoning).toBeUndefined();
    expect(sumSessionUsage([dispatch({ input: 100, output: 50, totalTokens: 150, costUsd: 0.01, reasoning: "40" })]).reasoning).toBeUndefined();
  });

  it("stores a child's reasoning tokens with its usage, and reads them back (#627)", () => {
    const stored = toChildUsage({ ...usage(150, 0.01), output: 50, reasoning: 40 });
    expect(stored).toEqual({ input: 150, output: 50, totalTokens: 150, costUsd: 0.01, reasoning: 40 });
    expect(fromChildUsage(stored).reasoning).toBe(40);
    expect(toChildUsage(usage(150))).not.toHaveProperty("reasoning");
  });

  it("keeps a child's input and output tokens apart", () => {
    const total = sumSessionUsage([dispatch({ input: 100, output: 7, totalTokens: 107, costUsd: 0.01 })]);
    expect(total).toMatchObject({ input: 100, output: 7, totalTokens: 107 });
  });

  it("a stored cost that is not a finite number counts as 0, so the total and the cap stay numbers", () => {
    for (const costUsd of [Number.NaN, Number.POSITIVE_INFINITY, "0.5", null]) {
      const usage = subagentDetailsUsage({ kind: "subagent", children: [{ usage: { input: 1, output: 1, totalTokens: 2, costUsd } }] });
      expect(usage?.cost.total, String(costUsd)).toBe(0);
    }
    const total = sumSessionUsage([assistant(10, 0.02), dispatch({ input: 1, output: 1, totalTokens: 2, costUsd: Number.NaN })]);
    expect(total.cost.total).toBeCloseTo(0.02, 6);
  });

  it("an aborted or failed child's report still adds the money it spent", () => {
    for (const status of ["aborted", "error"] as const) {
      const report = subagentReportMessage({
        childId: "sa-1",
        agent: "explorer",
        task: "t",
        toolCallId: "call-sa-1",
        details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status, usage: { input: 50, output: 5, totalTokens: 55, costUsd: 0.25 } }] },
        text: "stopped",
      });
      const total = sumSessionUsage([assistant(10, 0.01), report]);
      expect(total.cost.total, status).toBeCloseTo(0.26, 6);
      expect(total.totalTokens, status).toBe(65);
    }
  });
});

describe("sideUsageOnBranch", () => {
  it("counts the checks of Auto mode on this branch, for an allowed call and for a card", () => {
    const check = (id: string, parentId: string | null, decision: string, auto?: object) =>
      ({ type: "action_audit", id, parentId, timestamp: "t", event: { category: "approval", decision, toolCallId: id, toolName: "write", ...(auto ? { auto } : {}) } }) as unknown as SessionEntry;
    const entries = [
      check("a", null, "auto-approved", { model: "m", costUsd: 0.25 }),
      check("b", "a", "requested", { model: "m", costUsd: 0.5 }),
      check("c", "b", "approved"),
      check("other-branch", "a", "auto-approved", { model: "m", costUsd: 100 }),
    ];
    const total = sideUsageOnBranch(entries, "c").reduce((sum, { cost }) => sum + cost.total, 0);
    expect(total).toBeCloseTo(0.75);
  });
});
