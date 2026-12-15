import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { chatViewHarness } from "../../helpers/chat-view-harness";

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}
function assistantMessage(text: string): AgentMessage {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: 2 } as AgentMessage;
}

describe("M10 retry sends blocked snapshot text", () => {
  it.fails("A01-M10: Ask again re-runs the last transcript user turn, not a blocked send's snapshot", async () => {
    const messages = [userMessage("Q"), assistantMessage("A")];
    const sendPrompt = vi.fn(async (...args: unknown[]) => {
      (args[3] as (() => void) | undefined)?.();
    });
    const view = chatViewHarness<{ retryLast: () => Promise<void> }>({
      service: {
        isStreaming: () => false,
        getMessages: () => messages,
        getSessionToken: () => "session-a",
        sendPrompt,
        getError: () => undefined,
      },
      // A blocked send recorded its prepared prompt here but never ran.
      state: { lastSentPrompt: "BLOCKED snapshot", lastSentDisplay: "blocked typed" },
      clearEmptyState: vi.fn(),
      renderOutgoingUserMessage: vi.fn(),
      showServiceError: vi.fn(),
    });

    await view.retryLast();

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt.mock.calls[0][0]).toBe("Q");
  });
});
