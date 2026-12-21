import { describe, expect, it } from "vitest";
import {
  addChildUsage,
  childrenFromSession,
  childToolCallsFromTimeline,
  costUsd,
  gradeRun,
  tokenCount,
} from "../../../scripts/eval/tool-use-core";
import { parseRunRecord } from "../../../scripts/eval/tool-use-plan";
import { gradeRecord } from "../../../scripts/eval/tool-use-report";
import { formatSubagentReport } from "../../../src/agent/subagent-reports";

/**
 * #554: a subagent child's tool calls and cost must reach the eval trace, or an
 * eval undercounts cost and calls and favors moving work into a subagent.
 */

const line = (message: object): string => JSON.stringify({ type: "message", message });

const dispatch = line({
  role: "toolResult",
  toolCallId: "call-1",
  details: {
    kind: "subagent",
    children: [
      {
        agent: "explorer",
        task: "t",
        status: "done",
        childId: "sa-1",
        timelineArtifactId: "tl-1",
        usage: { input: 100, output: 50, totalTokens: 150, costUsd: 0.01 },
      },
    ],
  },
});

describe("childrenFromSession", () => {
  it("reads usage and timeline id from a dispatch result", () => {
    expect(childrenFromSession(dispatch)).toEqual([
      { childId: "sa-1", timelineArtifactId: "tl-1", usage: { input: 100, output: 50, totalTokens: 150, costUsd: 0.01 } },
    ]);
  });

  it("reads a background child from its injected report and counts a child seen twice once", () => {
    const report = formatSubagentReport({
      childId: "sa-1",
      agent: "explorer",
      toolCallId: "call-1",
      body: "found it",
      details: {
        kind: "subagent",
        children: [
          { agent: "explorer", task: "t", status: "done", timelineArtifactId: "tl-1", usage: { input: 200, output: 80, totalTokens: 280, costUsd: 0.02 } },
        ],
      },
    } as never);
    const raw = [dispatch, line({ role: "user", content: [{ type: "text", text: report }] })].join("\n");
    const children = childrenFromSession(raw);
    expect(children).toHaveLength(1);
    expect(children[0].usage?.totalTokens).toBe(280);
  });

  it("ignores a dispatch that only started (no usage, no timeline)", () => {
    const started = line({
      role: "toolResult",
      toolCallId: "c",
      details: { kind: "subagent", children: [{ agent: "a", task: "t", status: "running", childId: "sa-2" }] },
    });
    expect(childrenFromSession(started)).toEqual([]);
  });
});

describe("addChildUsage", () => {
  const children = [{ childId: "sa-1", usage: { input: 100, output: 50, totalTokens: 150, costUsd: 0.01 } }];

  it("adds tokens and billed cost to the parent's", () => {
    const usage = addChildUsage({ input: 1000, output: 100, totalTokens: 1100, billedUsd: 0.1 }, children);
    expect(tokenCount(usage)).toBe(1250);
    expect(usage.billedUsd).toBeCloseTo(0.11);
  });

  it("counts tokens when the parent only reports parts", () => {
    expect(tokenCount(addChildUsage({ input: 10, output: 5 }, children))).toBe(165);
  });

  it("drops the billed sum when a child has tokens but no cost, so the table prices the run", () => {
    const usage = addChildUsage({ input: 1000, output: 100, billedUsd: 0.1 }, [
      { childId: "sa-1", usage: { input: 100, output: 50, totalTokens: 150, costUsd: 0 } },
    ]);
    expect(usage.billedUsd).toBeUndefined();
    expect(costUsd(usage, { input: 0.000001, output: 0.000002, cacheRead: 0 })).toBeGreaterThan(0);
  });

  it("leaves usage alone without children", () => {
    const usage = { input: 1, billedUsd: 0.5 };
    expect(addChildUsage(usage, [])).toBe(usage);
  });
});

describe("childToolCallsFromTimeline", () => {
  const timeline = JSON.stringify([
    { type: "text", text: "looking" },
    { type: "tool", name: "search", status: "start", args: { query: "a" } },
    { type: "tool", name: "search", status: "end", isError: true },
    { type: "tool", name: "read", status: "start", args: { path: "n.md" } },
    { type: "tool", name: "read", status: "end" },
  ]);

  it("returns one call per start, with args and the error flag", () => {
    expect(childToolCallsFromTimeline(timeline)).toEqual([
      { name: "search", args: '{"query":"a"}', isError: true },
      { name: "read", args: '{"path":"n.md"}' },
    ]);
  });

  it("reads text that is not a timeline as no calls", () => {
    expect(childToolCallsFromTimeline("not json")).toEqual([]);
    expect(childToolCallsFromTimeline('{"a":1}')).toEqual([]);
  });
});

describe("the run record", () => {
  const record = {
    caseId: "c",
    run: 1,
    ms: 1,
    usage: { input: 1 },
    modelCalls: 1,
    observed: {
      files: {},
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [{ name: "subagent" }],
      childToolCalls: [{ name: "search" }, { name: "read" }, { name: "read" }],
      answer: "",
    },
  };

  it("keeps child calls through parseRunRecord", () => {
    expect(parseRunRecord(record, "t").observed.childToolCalls?.map((call) => call.name)).toEqual(["search", "read", "read"]);
  });

  it("counts child calls in the run's tool-call total, so maxToolCalls can catch a loop in the child", () => {
    const parsed = parseRunRecord(record, "t");
    const evalCase = { id: "c", turns: [{ say: "p", checks: [] }], seed: { files: {}, binaryFiles: {} }, checks: [] } as never;
    expect(gradeRecord(evalCase, parsed, { input: 0, output: 0, cacheRead: 0 }).toolCalls).toBe(4);
  });

  it("does not let a child call satisfy a tool_not_called check", () => {
    const parsed = parseRunRecord(record, "t");
    const grade = gradeRun({ id: "c", turns: [{ say: "p", checks: [] }], seed: { files: {}, binaryFiles: {} }, checks: [{ type: "tool_not_called", name: "search" }] } as never, parsed.observed);
    expect(grade.ok).toBe(true);
  });
});
