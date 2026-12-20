import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

describe("ChatTurn image attachment the model cannot take (M12)", () => {
  it("A01-M12: does not silently send: it warns the user or keeps the chips/text", async () => {
    const fakeService = {
      initialize: async () => {},
      getSessionToken: () => 1,
      isStreaming: () => false,
      isTurnInFlight: () => false,
      getMessages: () => [],
      queuedUserTexts: () => [],
      isPathIgnored: () => false,
      // The user attached with a vision model, then switched to a text-only one.
      supportsImages: () => false,
      sendPrompt: vi.fn(async (_prompt: string, _images: unknown, _token: number, onAccepted?: () => void) => {
        onAccepted?.();
      }),
    };
    const state = freshChatTabState();
    state.attachments = ["Pic.png"];
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const input = { value: "" };
    const statusTexts: string[] = [];
    const errorTexts: string[] = [];
    const composer = {
      queueComposerPrompt: vi.fn(),
      pushHistory: vi.fn(),
      clearQueuedPrompt: vi.fn(),
      endEditing: vi.fn(),
      setComposerValueQuiet: vi.fn((value: string) => {
        input.value = value;
      }),
      editIndex: null,
    };

    const deps = {
      app: {} as App,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => tab.state,
      isLiveTab: () => true,
      isRestoring: () => false,
      inputEl: () => input as unknown as HTMLTextAreaElement,
      statusEl: () =>
        ({
          setText: (text: string) => {
            statusTexts.push(text);
          },
        }) as unknown as HTMLElement,
      transcript: () => ({}),
      chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
      composer: () => composer,
      clearEmptyState: vi.fn(),
      effectiveActiveNote: () => null,
      handleSlashCommand: async () => false,
      sendPrompt: vi.fn(async () => {}),
      renderErrorMessage: (message: string) => {
        errorTexts.push(message);
      },
      renderOutgoingUserMessage: vi.fn(),
      renderTranscript: vi.fn(),
      showServiceError: vi.fn(),
      scrollToBottom: vi.fn(),
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
    } as unknown as ChatTurnDeps;

    const turn = new ChatTurn(deps);
    await turn.sendPrompt("describe this");

    const warned = [...statusTexts, ...errorTexts].some((text) => /Pic\.png|image/i.test(text));
    const keptForRetry = tab.state.attachments.includes("Pic.png") || input.value === "describe this";
    expect(warned || keptForRetry).toBe(true);
  });
});
