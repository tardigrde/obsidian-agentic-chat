import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

describe("ChatTurn edit-resend blocked by the provider gate (M6)", () => {
  it("A01-M6: does not truncate the conversation when the edited send never starts", async () => {
    const truncateMessages = vi.fn(async () => 1);
    const fakeService = {
      initialize: async () => {},
      getSessionToken: () => 1,
      isStreaming: () => false,
      isTurnInFlight: () => false,
      getMessages: () => [],
      queuedUserTexts: () => [],
      isPathIgnored: () => false,
      supportsImages: () => false,
      truncateMessages,
      // The preflight a real service makes first (no key / spend cap).
      getActiveProfile: () => ({ id: "openrouter" }),
      promptBlockReason: () => "No API key is set.",
      // Blocked shape (no API key / spend cap): the runtime returns without
      // ever calling the acceptance callback, as in chat-turn-blocked-send.
      sendPrompt: vi.fn(async () => {}),
    };
    const state = freshChatTabState();
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const input = { value: "" };
    const composer = {
      queueComposerPrompt: vi.fn(),
      pushHistory: vi.fn(),
      clearQueuedPrompt: vi.fn(),
      endEditing: vi.fn(),
      setComposerValueQuiet: vi.fn((value: string) => {
        input.value = value;
      }),
      editIndex: 1,
    };

    const deps = {
      app: {} as App,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => tab.state,
      isLiveTab: () => true,
      isRestoring: () => false,
      inputEl: () => input as unknown as HTMLTextAreaElement,
      statusEl: () => ({ setText: vi.fn() }) as unknown as HTMLElement,
      transcript: () => ({}),
      chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
      composer: () => composer,
      clearEmptyState: vi.fn(),
      effectiveActiveNote: () => null,
      handleSlashCommand: async () => false,
      sendPrompt: vi.fn(async () => {}),
      renderErrorMessage: vi.fn(),
      renderOutgoingUserMessage: vi.fn(),
      renderTranscript: vi.fn(),
      showServiceError: vi.fn(),
      scrollToBottom: vi.fn(),
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
    } as unknown as ChatTurnDeps;

    const turn = new ChatTurn(deps);
    // The real wiring: deps.sendPrompt is this ChatTurn's own sendPrompt.
    deps.sendPrompt = (text) => turn.sendPrompt(text);

    await turn.editAndResend(1, "edited text");

    // A send that never starts must not change the conversation.
    expect(truncateMessages).not.toHaveBeenCalled();
    expect(input.value).toBe("edited text");
  });
});
