import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";
import { FakeApp } from "../../helpers/fake-vault";

describe("M1 blocked send loses text typed during preparation", () => {
  it("A01-M1: appends the blocked text to a draft typed while preparing, keeping its chips", async () => {
    const fakeApp = new FakeApp();
    await fakeApp.vault.create("Other.md", "other body");
    const input = { value: "" };
    const fakeService = {
      // Typing the next draft happens during preparation (first await).
      initialize: async () => {
        input.value = "next draft";
      },
      getSessionToken: () => 1,
      isStreaming: () => false,
      isTurnInFlight: () => false,
      isPathIgnored: () => false,
      getMessages: () => [],
      queuedUserTexts: () => [],
      supportsImages: () => false,
      reportSessionChanged: vi.fn(),
      getActiveProfile: () => ({ id: "openrouter" }),
      // Blocked: resolves without the acceptance callback.
      sendPrompt: vi.fn(async () => {}),
    };
    const state = freshChatTabState();
    state.attachments = ["Other.md"];
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const deps = {
      app: fakeApp as unknown as App,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => tab.state,
      isLiveTab: () => true,
      isRestoring: () => false,
      inputEl: () => input as unknown as HTMLTextAreaElement,
      statusEl: () => ({ setText: vi.fn() }) as unknown as HTMLElement,
      transcript: () => ({}),
      chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
      composer: () => ({
        queueComposerPrompt: vi.fn(),
        pushHistory: vi.fn(),
        clearQueuedPrompt: vi.fn(),
        endEditing: vi.fn(),
        setComposerValueQuiet: vi.fn((value: string) => {
          input.value = value;
        }),
        editIndex: null,
      }),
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

    await new ChatTurn(deps).sendPrompt("first text");

    expect(tab.state.attachments).toEqual(["Other.md"]);
    expect(input.value).toContain("first text");
    expect(input.value).toContain("next draft");
  });
});
