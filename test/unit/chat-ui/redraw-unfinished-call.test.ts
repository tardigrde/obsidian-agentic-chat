import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { failedLastTurnIndex } from "../../../src/agent/message-content";
import { buildChatTranscript } from "../../../src/session/chat-transcript";
import { healDanglingToolCalls, isHealedResult } from "../../../src/session/dangling-tool-calls";
import type { SessionEntry } from "../../../src/session/jsonl";
import { renderChatTranscriptHistory, type TranscriptHistoryView } from "../../../src/ui/chat-transcript-renderer";

const msg = (value: unknown): AgentMessage => value as AgentMessage;
const user = (text: string) => msg({ role: "user", content: text });
const call = () => msg({ role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "delete", arguments: {} }], stopReason: "toolUse" });
const result = (text: string) => msg({ role: "toolResult", toolCallId: "call_1", toolName: "delete", content: [{ type: "text", text }], isError: false });

/** What a redraw shows under each reply: the saved chat, plus the loaded one the agent holds. */
function redrawn(saved: AgentMessage[]): (string | undefined)[] {
  const entries = saved.map((message, index) => ({
    type: "message", id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp: "", message,
  })) as unknown as SessionEntry[];
  const shown: (string | undefined)[] = [];
  const view = {
    host: { app: {}, component: {}, renderEmptyState: () => {}, isStreaming: () => false },
    messagesEl: { empty: () => {}, querySelector: () => null },
    reportSources: new Set<string>(),
    bubble: null,
    activity: {},
    allSegments: [],
    pin: { reset: () => {} },
    resetSegments: () => {},
    pendingUserSlots: { clear: () => {} },
    renderAssistantMessage: (_message: unknown, results: Map<string, { text: string }>) => shown.push(results.get("call_1")?.text),
    renderUserMessage: () => {},
    collectAttached: () => [],
    resumeClock: () => {},
    showWaiting: () => {},
    renderSubagentReport: () => false,
    finishTurn: () => {},
  } as unknown as TranscriptHistoryView;
  renderChatTranscriptHistory(view, buildChatTranscript(entries, `e${saved.length - 1}`, healDanglingToolCalls(saved)));
  return shown;
}

describe("a redraw of a call that never got a result", () => {
  it("still lets Ask again continue the cut-off turn", () => {
    const saved = [user("a"), call()];
    const entries = saved.map((message, index) => ({
      type: "message", id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp: "", message,
    })) as unknown as SessionEntry[];
    const history = buildChatTranscript(entries, "e1", healDanglingToolCalls(saved)).messages;
    expect(failedLastTurnIndex(history)).toBe(history.length);
  });

  it("reads a saved error result of another shape as a real one", () => {
    expect(isHealedResult(msg({ role: "toolResult", toolCallId: "call_1", isError: true }))).toBe(false);
  });

  it("leaves a later call with the same id its own result", () => {
    expect(redrawn([user("a"), call(), user("b"), call(), result("deleted")])).toEqual([undefined, "deleted"]);
  });
});
