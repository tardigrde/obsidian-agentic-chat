import { describe, expect, it } from "vitest";
import { subagentReportMessage } from "../../../src/agent/subagent-reports";
import { renderChatTranscriptHistory, type TranscriptHistoryView } from "../../../src/ui/chat-transcript-renderer";

const report: Parameters<typeof subagentReportMessage>[0] = {
  childId: "sa-1",
  agent: "explorer",
  task: "List the notes.",
  toolCallId: "call-1",
  text: "Listed the notes.",
  details: { kind: "subagent", children: [{ agent: "explorer", task: "List the notes.", status: "done", childId: "sa-1" }] },
};

describe("a redraw while a finished child's report still waits", () => {
  it("gives the row its final state before it calls any child interrupted", () => {
    const calls: string[] = [];
    const view = {
      host: { app: {}, component: {}, renderEmptyState: () => {}, subagentReports: () => [subagentReportMessage(report)] },
      messagesEl: { empty: () => {}, querySelector: () => null },
      reportSources: new Set<string>(),
      attachedSources: new Set<string>(),
      stepAnchors: new Map(),
      bubble: null,
      activity: null,
      allSegments: [{ settleOrphanedChildren: () => calls.push("settle") }],
      updateSubagent: (toolCallId: string, details: { children: { status: string }[] }) => calls.push(`${toolCallId} ${details.children[0]?.status}`),
      pin: { reset: () => {} },
      resetSegments: () => {},
      pendingUserSlots: { clear: () => {} },
      finishTurn: () => {},
      showWaiting: () => {},
    } as unknown as TranscriptHistoryView;

    renderChatTranscriptHistory(view, { messages: [], items: [] } as never);

    expect(calls).toEqual(["call-1 done", "settle"]);
  });
});
