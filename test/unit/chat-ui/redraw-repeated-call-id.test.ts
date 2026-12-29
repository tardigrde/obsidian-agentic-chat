import { describe, expect, it } from "vitest";
import { renderChatTranscriptHistory, type TranscriptHistoryView } from "../../../src/ui/chat-transcript-renderer";

/** A provider may number the calls of every reply from the start again. */
const call = (name: string) => ({ role: "assistant", content: [{ type: "toolCall", id: "call_1", name, arguments: {} }], stopReason: "toolUse" });
const result = (text: string) => ({ role: "toolResult", toolCallId: "call_1", toolName: "x", content: [{ type: "text", text }], isError: false });

describe("a redraw of calls that share an id", () => {
  it("gives each call the result that followed it", () => {
    const messages = [call("search_tools"), result("found tools"), call("delete"), result("deleted")];
    const shown: (string | undefined)[] = [];
    const view = {
      host: { app: {}, component: {}, renderEmptyState: () => {} },
      messagesEl: { empty: () => {}, querySelector: () => null },
      reportSources: new Set<string>(),
      bubble: null,
      activity: {},
      allSegments: [],
      pin: { reset: () => {} },
      resetSegments: () => {},
      pendingUserSlots: { clear: () => {} },
      renderAssistantMessage: (_message: unknown, results: Map<string, { text: string }>) => shown.push(results.get("call_1")?.text),
      renderSubagentReport: () => false,
      finishTurn: () => {},
    } as unknown as TranscriptHistoryView;
    renderChatTranscriptHistory(view, { messages, items: messages.flatMap((message, index) => (message.role === "assistant" ? [{ kind: "message", message, index }] : [])) } as never);
    expect(shown).toEqual(["found tools", "deleted"]);
  });
});
