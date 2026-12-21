import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { retryLastTurn } from "../../../src/ui/retry-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";

const user = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
const answer = (text: string): AgentMessage => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 }) as AgentMessage;

function setup() {
  const messages = [user("first"), answer("one"), user("second"), answer("two")];
  const sendPrompt = vi.fn(async () => {});
  const service = {
    isStreaming: () => false,
    isTurnInFlight: () => false,
    getMessages: () => messages,
    getSessionToken: () => 1,
    sendPrompt,
    continueTurn: vi.fn(async () => {}),
  };
  const tab = { service, state: freshChatTabState() } as unknown as ChatTab;
  const status = { setText: vi.fn() };
  const deps = {
    activeTab: () => tab,
    state: () => tab.state,
    statusEl: () => status as unknown as HTMLElement,
    clearEmptyState: vi.fn(),
    scrollToBottom: vi.fn(),
    isLiveTab: () => true,
    renderOutgoingUserMessage: vi.fn(),
    showServiceError: vi.fn(),
    renderErrorMessage: vi.fn(),
    renderTranscript: vi.fn(),
  };
  return { deps, sendPrompt, status };
}

describe("Ask again on an older answer (CH-140-1)", () => {
  it("says it is not the last answer and sends nothing", async () => {
    const { deps, sendPrompt, status } = setup();
    await retryLastTurn(deps, () => false, 1);
    expect(status.setText).toHaveBeenCalledWith("This answer is not the last one. Edit its prompt to send it again.");
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("re-runs the prompt from the last answer", async () => {
    const { deps, sendPrompt, status } = setup();
    await retryLastTurn(deps, () => false, 3);
    expect(status.setText).not.toHaveBeenCalled();
    expect(sendPrompt).toHaveBeenCalledTimes(1);
  });
});
