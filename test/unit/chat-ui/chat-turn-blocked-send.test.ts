import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

describe("ChatTurn blocked send", () => {
  it("a blocked send after a tab switch parks its text in that tab's draft", async () => {
    let live = true;
    const fakeService = {
      // The switch away happens while the send prepares (its first await).
      initialize: async () => {
        live = false;
      },
      getSessionToken: () => 1,
      isStreaming: () => false,
      isTurnInFlight: () => false,
      // Never reached here (preparation returns null), and would never call
      // its acceptance callback if it were: the blocked-send shape.
      sendPrompt: vi.fn(async () => {}),
    };
    const state = freshChatTabState();
    state.attachments = ["Notes/a.md"];
    // deliver() already cleared the composer, and the tab switch parks that
    // cleared value as this tab's draft.
    state.draft = "";
    const tab = {
      service: fakeService,
      unsubscribe: () => {},
      state,
    } as unknown as ChatTab;
    const input = { value: "" };

    const deps = {
      app: {} as App,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => tab.state,
      isLiveTab: () => live,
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
        setComposerValueQuiet: vi.fn(),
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

    const turn = new ChatTurn(deps);
    await turn.sendPrompt("long prompt with attachments");

    // The chips stay with the unsent text (they were never consumed).
    expect(tab.state.attachments).toEqual(["Notes/a.md"]);
    // The text must wait in this tab's own draft, not be dropped.
    expect(tab.state.draft).toBe("long prompt with attachments");
  });
});
