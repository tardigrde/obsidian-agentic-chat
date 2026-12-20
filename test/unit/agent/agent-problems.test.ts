import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  agentProblemsFromEntries,
  stoppedChildDetails,
  stoppedChildProblem,
  stoppedChildrenUsage,
  unreportedStoppedChildren,
  type StoppedChildProblem,
} from "../../../src/agent/agent-problems";
import { buildSummaryMessage, collectCompactedChildRuns } from "../../../src/agent/compaction";
import { subagentReportMessage } from "../../../src/agent/subagent-reports";
import type { SessionEntry } from "../../../src/session/jsonl";
import type { SubagentReport } from "../../../src/tools/subagent-tool";

const USAGE = { input: 400, output: 100, totalTokens: 500, costUsd: 0.25 };

function report(status: "done" | "aborted", toolCallId = "call-1", childId = "sa-1"): SubagentReport {
  return {
    childId,
    agent: "explorer",
    task: "map",
    toolCallId,
    details: { kind: "subagent", children: [{ agent: "explorer", task: "map", status, childId, usage: USAGE, summary: "Stopped by you" }] },
    text: "stopped",
  };
}

const entry = (problem: unknown, id = "e1"): SessionEntry =>
  ({ type: "agent_problem", id, parentId: null, timestamp: "2026-12-10T00:00:00.000Z", problem }) as SessionEntry;

describe("agent problems (#578 SC-4)", () => {
  it("records a stopped child, and nothing for a child that finished", () => {
    expect(stoppedChildProblem(report("done"))).toBeUndefined();
    expect(stoppedChildProblem(report("aborted"))).toEqual({
      category: "child_aborted",
      toolCallId: "call-1",
      childId: "sa-1",
      agent: "explorer",
      usage: USAGE,
      summary: "Stopped by you",
    });
  });

  it("reads every problem with a category, keeps an unknown category, and skips a malformed entry", () => {
    const stopped = stoppedChildProblem(report("aborted"));
    const problems = agentProblemsFromEntries([
      entry(stopped, "a"),
      entry({ category: "spend_overrun", amountUsd: 2 }, "b"),
      entry({ nope: true }, "c"),
      entry(null, "d"),
    ]);
    expect(problems).toEqual([stopped, { category: "spend_overrun", amountUsd: 2 }]);
    // A category this build does not count is kept, never counted.
    expect(stoppedChildrenUsage(problems, []).cost.total).toBeCloseTo(0.25, 10);
  });

  it("stops counting a stopped child once its own report is in the transcript; another run of the same id still counts", () => {
    const problems = [stoppedChildProblem(report("aborted", "call-1", "sa-1")) as StoppedChildProblem];
    const sameRun: AgentMessage[] = [subagentReportMessage(report("aborted", "call-1", "sa-1"))];
    const otherRun: AgentMessage[] = [subagentReportMessage(report("aborted", "call-9", "sa-1"))];
    expect(unreportedStoppedChildren(problems, sameRun)).toEqual([]);
    expect(stoppedChildrenUsage(problems, sameRun).cost.total).toBe(0);
    expect(unreportedStoppedChildren(problems, otherRun)).toHaveLength(1);
  });

  it("counts a run recorded twice once", () => {
    const stopped = stoppedChildProblem(report("aborted")) as StoppedChildProblem;
    expect(stoppedChildrenUsage([stopped, { ...stopped }], []).cost.total).toBeCloseTo(0.25, 10);
  });

  it("stops counting a run once a compaction summary carries its report's spend", () => {
    const stopped = stoppedChildProblem(report("aborted")) as StoppedChildProblem;
    const summary = (runs: Array<{ toolCallId: string; childId: string }>) => buildSummaryMessage("summary", 1, undefined, undefined, runs);
    expect(stoppedChildrenUsage([stopped], [summary([{ toolCallId: "call-1", childId: "sa-1" }])]).cost.total).toBe(0);
    // Another run in the same summary does not release this one.
    expect(stoppedChildrenUsage([stopped], [summary([{ toolCallId: "call-9", childId: "sa-1" }])]).cost.total).toBeCloseTo(0.25, 10);
    // The report the summary folded in is recorded for the next compaction too.
    const folded = summary([{ toolCallId: "call-1", childId: "sa-1" }]);
    expect(collectCompactedChildRuns([subagentReportMessage(report("aborted"))])).toEqual([{ toolCallId: "call-1", childId: "sa-1" }]);
    expect(collectCompactedChildRuns([folded])).toEqual([{ toolCallId: "call-1", childId: "sa-1" }]);
  });

  it("ignores a stopped-child problem without its ids", () => {
    expect(unreportedStoppedChildren([{ category: "child_aborted", childId: "sa-1" }], [])).toEqual([]);
  });

  it("a string token count in a stored problem does not poison the total", () => {
    const stopped = {
      category: "child_aborted",
      toolCallId: "c1",
      childId: "sa-1",
      agent: "explorer",
      usage: { input: "400", output: 100, totalTokens: 500, costUsd: 0.25 },
    } as unknown as StoppedChildProblem;
    const total = stoppedChildrenUsage([stopped], []);
    expect(total.input).toBe(0);
    expect(total.output).toBe(100);
    expect(total.totalTokens).toBe(500);
    expect(total.cost.total).toBeCloseTo(0.25, 10);
  });

  it("non-finite token counts in a stored problem count as 0, cost still counts", () => {
    const stopped = {
      category: "child_aborted",
      toolCallId: "c1",
      childId: "sa-1",
      agent: "explorer",
      usage: { input: Number.POSITIVE_INFINITY, output: "lots", totalTokens: Number.NaN, costUsd: 0.25 },
    } as unknown as StoppedChildProblem;
    const total = stoppedChildrenUsage([stopped], []);
    expect(total.input).toBe(0);
    expect(total.output).toBe(0);
    expect(total.totalTokens).toBe(0);
    expect(total.cost.total).toBeCloseTo(0.25, 10);
  });

  it("a malformed stored usage reaches the stopped row as finite numbers only", () => {
    const stopped = {
      category: "child_aborted",
      toolCallId: "c1",
      childId: "sa-1",
      agent: "explorer",
      usage: { input: "400", output: Number.POSITIVE_INFINITY, totalTokens: Number.NaN, costUsd: 0.25 },
    } as unknown as StoppedChildProblem;
    const details = stoppedChildDetails(stopped);
    expect(details.children[0]?.usage).toEqual({ input: 0, output: 0, totalTokens: 0, costUsd: 0.25 });
  });

  it("settles the row as stopped, with its spend and stop reason", () => {
    const details = stoppedChildDetails(stoppedChildProblem(report("aborted")) as StoppedChildProblem);
    expect(details.children[0]).toMatchObject({ status: "aborted", childId: "sa-1", summary: "Stopped by you", usage: USAGE });
  });
});

describe("a stopped child after a reload (A07-M19)", () => {
  it("keeps how long it ran and its timeline", () => {
    const stopped = report("aborted");
    Object.assign(stopped.details.children[0], { durationMs: 4200, timelineArtifactId: "art-1" });
    const details = stoppedChildDetails(stoppedChildProblem(stopped) as StoppedChildProblem);
    expect(details.children[0]).toMatchObject({ durationMs: 4200, timelineArtifactId: "art-1" });
  });
});
