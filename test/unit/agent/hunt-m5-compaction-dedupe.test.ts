import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { buildSummaryMessage } from "../../../src/agent/compaction";
import { composeContext } from "../../../src/agent/prompt-context";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";
import { FakeApp } from "../../helpers/fake-vault";

describe("M5 dedupe across the triggering auto-compaction", () => {
  it("A06-M5: re-sends a note in full when the turn's compaction folds the copy the model held", async () => {
    const fake = new FakeApp() as FakeApp & App;
    const body = `UNIQUE NOTE BODY ${"detail ".repeat(40)}`;
    await fake.vault.create("Note.md", body);

    const section = `Contents of note "Note.md":\n\n${body}`;
    const firstSent = composeContext([section], null);
    let messages: unknown[] = [
      { role: "user", content: firstSent, timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
      { role: "user", content: "later turns fill the window", timestamp: 3 },
    ];

    let promptSeenByModel = "";
    const fakeService = {
      initialize: async () => {},
      getSessionToken: () => 1,
      queuedUserTexts: () => [],
      getMessages: () => messages,
      // AgentService reports that this send triggers automatic compaction.
      isAutoCompactionDue: () => true,
      isPathIgnored: () => false,
      supportsImages: () => false,
      // AgentService.sendPrompt compacts inside its prompt-turn runtime,
      // before the prepared prompt reaches the model.
      sendPrompt: vi.fn(async (prompt: string, _images: unknown, _token: unknown, onAccepted?: () => void) => {
        messages = [buildSummaryMessage("summary of earlier turns", 4)];
        promptSeenByModel = prompt;
        onAccepted?.();
      }),
    };

    const state = freshChatTabState();
    state.attachments = ["Note.md"];
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;

    const deps = {
      app: fake,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => tab.state,
      isLiveTab: () => true,
      isRestoring: () => false,
      inputEl: () => ({ value: "" }) as unknown as HTMLTextAreaElement,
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

    await new ChatTurn(deps).sendPrompt("use the attached note");

    // prompt-context promises: after compaction the section is sent in full
    // once more, because the model no longer holds the old copy.
    expect(promptSeenByModel).toContain(body);
  });

  it("an edit above the only compaction line does not re-send a note the kept history holds", async () => {
    const fake = new FakeApp() as FakeApp & App;
    const body = `UNIQUE NOTE BODY ${"detail ".repeat(40)}`;
    await fake.vault.create("Note.md", body);
    const history = [
      { role: "user", content: composeContext([`Contents of note "Note.md":\n\n${body}`], null), timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
      { role: "user", content: "second", timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 4 },
    ];
    let prompt = "";
    const fakeService = {
      initialize: async () => {},
      getSessionToken: () => 1,
      queuedUserTexts: () => [],
      getMessages: () => [buildSummaryMessage("everything so far", 5)],
      getChatMessages: () => history,
      getChatTranscript: () => ({ contextStartIndex: 4, items: [{ kind: "compaction" }] }),
      isStreaming: () => false,
      isTurnInFlight: () => false,
      promptBlockReason: () => undefined,
      truncateMessages: vi.fn(async () => 1),
      isPathIgnored: () => false,
      supportsImages: () => false,
      sendPrompt: vi.fn(async (sent: string, _images: unknown, _token: unknown, onAccepted?: () => void) => {
        prompt = sent;
        onAccepted?.();
      }),
    };
    const state = freshChatTabState();
    state.attachments = ["Note.md"];
    const tab = { service: fakeService, unsubscribe: () => {}, state } as unknown as ChatTab;
    const deps = {
      app: fake,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => tab.state,
      isLiveTab: () => true,
      isRestoring: () => false,
      inputEl: () => ({ value: "" }) as unknown as HTMLTextAreaElement,
      statusEl: () => ({ setText: vi.fn() }) as unknown as HTMLElement,
      transcript: () => ({}),
      chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
      composer: () => ({ queueComposerPrompt: vi.fn(), pushHistory: vi.fn(), clearQueuedPrompt: vi.fn(), endEditing: vi.fn(), setComposerValueQuiet: vi.fn(), editIndex: null }),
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

    await new ChatTurn(deps).editAndResend(2, "second edited", tab, ["Note.md"]);

    expect(prompt).toContain("second edited");
    expect(prompt).not.toContain(body);
  });
});
