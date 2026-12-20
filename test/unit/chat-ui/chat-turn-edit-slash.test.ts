import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

describe("ChatTurn edit-resend of a slash-led turn (M21)", () => {
  it("A01-M21: rewinds and resends the edited text instead of running it as a command", async () => {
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
      promptBlockReason: () => undefined,
      truncateMessages,
      sendPrompt: vi.fn(async (_prompt: string, _images: unknown, _token: number, onAccepted?: () => void) => {
        onAccepted?.();
      }),
    };
    const state = freshChatTabState();
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const input = { value: "/new" };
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
    // Mirrors ChatActions.handleSlashCommand for a known command (/new):
    // the handler runs and returns true.
    const handleSlashCommand = vi.fn(async () => true);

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
      handleSlashCommand,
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
    deps.sendPrompt = (text) => turn.sendPrompt(text);

    await turn.submit("enter");

    expect(truncateMessages).toHaveBeenCalledTimes(1);
    expect(fakeService.sendPrompt).toHaveBeenCalledWith(
      "/new",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });
});
