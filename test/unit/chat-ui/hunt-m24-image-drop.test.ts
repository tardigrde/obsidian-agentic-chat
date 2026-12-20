import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

describe("hunt M24: image dropped at send is not silent", () => {
  it("A06-M24: shows a reason or keeps the chip when the model cannot take the attached image", async () => {
    const sentPrompts: string[] = [];
    const fakeService = {
      initialize: async () => undefined,
      getSessionToken: () => 1,
      getMessages: () => [],
      queuedUserTexts: () => [],
      isStreaming: () => false,
      isTurnInFlight: () => false,
      supportsImages: () => false,
      sendPrompt: vi.fn(async (prompt: string, _images: unknown, _token: number, onAccepted?: () => void) => {
        sentPrompts.push(prompt);
        onAccepted?.();
      }),
    };
    const state = freshChatTabState();
    state.attachments = ["Image.png"];
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const input = { value: "" };
    const statusSetText = vi.fn();
    const renderErrorMessage = vi.fn();

    const deps = {
      app: {} as App,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => tab.state,
      isLiveTab: () => true,
      isRestoring: () => false,
      inputEl: () => input as unknown as HTMLTextAreaElement,
      statusEl: () => ({ setText: statusSetText }) as unknown as HTMLElement,
      transcript: () => ({}),
      chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
      composer: () => ({
        queueComposerPrompt: vi.fn(),
        pushHistory: vi.fn(),
        clearQueuedPrompt: vi.fn(),
        endEditing: vi.fn(),
        setComposerValueQuiet: vi.fn(),
        editIndex: null,
      }),
      clearEmptyState: vi.fn(),
      effectiveActiveNote: () => null,
      handleSlashCommand: async () => false,
      sendPrompt: vi.fn(async () => {}),
      renderErrorMessage,
      renderOutgoingUserMessage: vi.fn(),
      renderTranscript: vi.fn(),
      showServiceError: vi.fn(),
      scrollToBottom: vi.fn(),
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
    } as unknown as ChatTurnDeps;

    const turn = new ChatTurn(deps);
    await turn.sendPrompt("what is in this picture?");

    const noticeText = [
      ...renderErrorMessage.mock.calls.map((c: unknown[]) => String(c[0])),
      ...statusSetText.mock.calls.map((c: unknown[]) => String(c[0])),
    ].join("\n");
    const noticed = /image|picture|skip|drop|not sent|can't|cannot|do not support/i.test(noticeText);
    // Either a visible reason, or the send is blocked so the chip (and text) stay.
    expect(noticed || tab.state.attachments.length > 0 || sentPrompts.length === 0).toBe(true);
  });
});
