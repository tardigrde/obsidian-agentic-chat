import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import { AgentRuntimeResourceState } from "../../../src/agent/runtime-resource-state";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { ReadMemo } from "../../../src/vault/read-memo";
import { FakeApp } from "../../helpers/fake-vault";
import { fakeAdapter } from "../../support/fake-adapter";

describe("M2: ignored-paths change applies to the first prompt built after it", () => {
  it("A04-M2: does not send a newly ignored attachment in the prompt assembled before the turn reload", async () => {
    const fake = new FakeApp();
    await fake.vault.createFolder("Private");
    await fake.vault.create("Private/secret.md", "TOPSECRET-BODY");
    (fake.vault as unknown as { adapter: unknown }).adapter = fakeAdapter({ "AGENTS.md": "# instructions" });

    const current: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      ignoredGlobs: "",
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        enabled: { tools: true },
      },
    };
    const resources = new AgentRuntimeResourceState({
      app: fake as unknown as App,
      getSettings: () => current,
      readMemo: new ReadMemo(),
      webFetch: async () => ({ status: 200, text: "", headers: {} }),
    });
    await resources.reload();
    expect(resources.isPathIgnored("Private/secret.md")).toBe(false);

    // The user now adds the rule in Settings. Saving settings does not reload
    // runtime resources; the reload happens inside the turn, after the prompt
    // has been assembled from the (stale) matcher.
    current.ignoredGlobs = "Private/**";

    let sentPrompt = "";
    const fakeService = {
      initialize: async () => {},
      getSessionToken: () => 1,
      isStreaming: () => false,
      isTurnInFlight: () => false,
      isPathIgnored: (path: string) => resources.isPathIgnored(path),
      getMessages: () => [],
      queuedUserTexts: () => [],
      supportsImages: () => false,
      sendPrompt: async (prompt: string, _images: unknown, _token: number, onAccepted?: () => void) => {
        // Real path: prompt-turn-runtime reloads resources here — after assembly.
        await resources.reload();
        sentPrompt = prompt;
        onAccepted?.();
      },
    };
    const state = freshChatTabState();
    state.attachments = ["Private/secret.md"];
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const input = { value: "summarize this" };
    const deps = {
      app: fake as unknown as App,
      service: () => fakeService,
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

    await new ChatTurn(deps).sendPrompt("summarize this");

    // privacy.md: a matching note is never sent. The reload inside the turn
    // must not come too late for the prompt built before it.
    expect(sentPrompt).toContain("summarize this");
    expect(sentPrompt).not.toContain("TOPSECRET-BODY");
  });
});
