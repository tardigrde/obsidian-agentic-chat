import { describe, expect, it } from "vitest";
import { renderChatTranscriptHistory, type TranscriptHistoryView } from "../../../src/ui/chat-transcript-renderer";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
/** As the service marks a message sent while the turn runs. */
const steer = (text: string) => ({ ...user(text), midTurn: true });
const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], stopReason: "toolUse" };
const result = { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false };

/** The message a redraw during a turn takes the turn's clock from. */
function clockPrompt(messages: object[]): string | undefined {
  let picked: string | undefined;
  const view = {
    host: { app: {}, component: {}, renderEmptyState: () => {}, isStreaming: () => true },
    messagesEl: { empty: () => {}, querySelector: () => null },
    reportSources: new Set<string>(),
    bubble: null,
    activity: {},
    allSegments: [],
    pin: { reset: () => {} },
    resetSegments: () => {},
    pendingUserSlots: { clear: () => {} },
    renderUserMessage: () => {},
    renderAssistantMessage: () => {},
    renderSubagentReport: () => false,
    collectAttached: () => [],
    showWaiting: () => {},
    finishTurn: () => {},
    resumeClock: (prompt: { content: { text: string }[] }) => void (picked = prompt.content[0]?.text),
  } as unknown as TranscriptHistoryView;
  renderChatTranscriptHistory(view, { messages, items: messages.map((message, index) => ({ kind: "message", message, index })) } as never);
  return picked;
}

describe("the waiting time of a turn drawn again", () => {
  it("counts from the prompt that started the turn, not from a message it took on the way", () => {
    expect(clockPrompt([user("start"), call, result, steer("also this")])).toBe("start");
    expect(clockPrompt([user("start"), call, result, steer("also this"), call, result])).toBe("start");
    // Sent while the reply streamed: no tool ran before it.
    expect(clockPrompt([user("start"), { role: "assistant", content: [], stopReason: "stop" }, steer("also this")])).toBe("start");
    expect(clockPrompt([user("old"), { role: "assistant", content: [], stopReason: "stop" }, user("next")])).toBe("next");
  });

  it("counts from a prompt sent after a turn that ended on its tool call", () => {
    expect(clockPrompt([user("start"), call, result, user("next")])).toBe("next");
  });
});
