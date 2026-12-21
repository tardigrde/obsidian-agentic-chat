import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";
import { SavedTabs } from "../../../src/ui/view-tab-state";

function harness(isRestoring: () => boolean) {
  const sendPrompt = vi.fn(async () => {});
  const service = { isStreaming: () => false, isTurnInFlight: () => false, sendPrompt };
  const tab = { service, unsubscribe: () => {}, state: freshChatTabState() } as unknown as ChatTab;
  const input = { value: "hello", style: {}, dispatchEvent: () => true };
  const status = { setText: vi.fn() };
  const deps = {
    app: {} as App,
    service: () => service as unknown as AgentService,
    activeTab: () => tab,
    state: () => tab.state,
    isLiveTab: () => true,
    isRestoring,
    inputEl: () => input as unknown as HTMLTextAreaElement,
    statusEl: () => status as unknown as HTMLElement,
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
  return { turn: new ChatTurn(deps), input, status, sendPrompt, deps };
}

describe("a send while the saved tabs restore", () => {
  it("keeps the draft, sends nothing and says why", async () => {
    const { turn, input, status, sendPrompt, deps } = harness(() => true);

    await turn.submit("enter");

    // The send path calls deps.sendPrompt, which reaches the service: neither may run.
    expect(vi.mocked(deps.sendPrompt)).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(input.value).toBe("hello");
    expect(status.setText).toHaveBeenCalledWith(expect.stringMatching(/restoring/i));
  });
});

describe("SavedTabs.isRestoring", () => {
  it("is true from load until the restore ends, then false", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: boolean[] = [];
    const saved: SavedTabs = new SavedTabs({
      tabs: () => ({ allTabs: () => [], activeIndexValue: 0 }) as never,
      restore: async () => {
        seen.push(saved.isRestoring());
        await gate;
      },
      save: () => {},
    });
    expect(saved.isRestoring()).toBe(false);
    const loading = saved.load({ openTabs: ["sessions/a.jsonl"], activeTab: 0 });
    await Promise.resolve();
    expect(saved.isRestoring()).toBe(true);
    release();
    await loading;
    expect(saved.isRestoring()).toBe(false);
    expect(seen).toEqual([true]);
  });
});
