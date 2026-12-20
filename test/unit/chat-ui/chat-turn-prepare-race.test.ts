import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

describe("ChatTurn second send during preparation (M9)", () => {
  it("A01-M9: keeps the first send first: a submit during preparation is guarded", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let initializeCalls = 0;
    let inFlight = false;
    const accepted: string[] = [];
    const statusTexts: string[] = [];

    const fakeService = {
      // The first send's preparation stalls here (large image/note encode);
      // later preparations pass straight through.
      initialize: async () => {
        initializeCalls += 1;
        if (initializeCalls === 1) await gate;
      },
      getSessionToken: () => 1,
      isStreaming: () => false,
      // Mirrors AgentPromptTurnRuntime: the in-flight flag flips only when
      // run() is entered, i.e. after preparation reaches sendPrompt.
      isTurnInFlight: () => inFlight,
      getMessages: () => [],
      queuedUserTexts: () => [],
      isPathIgnored: () => false,
      supportsImages: () => false,
      sendPrompt: vi.fn(async (prompt: string, _images: unknown, _token: number, onAccepted?: () => void) => {
        if (inFlight) return; // runtime guard: already starting
        inFlight = true;
        accepted.push(prompt);
        onAccepted?.();
      }),
    };
    const state = freshChatTabState();
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const input = { value: "one" };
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

    const first = turn.submit("enter");
    await Promise.resolve();
    await Promise.resolve();
    expect(initializeCalls).toBe(1);

    // The user types and sends a second message while the first prepares.
    input.value = "two";
    const second = turn.submit("enter");
    await second;

    releaseFirst();
    await first;

    // Order is preserved: "one" is accepted, "two" waits/is guarded.
    expect(accepted).toEqual(["one"]);
    expect(statusTexts.join(" ")).toContain("already starting");
  });
});
