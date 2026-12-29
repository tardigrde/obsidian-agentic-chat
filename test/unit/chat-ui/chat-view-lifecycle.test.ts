import { describe, expect, it, vi } from "vitest";
import type { ChatTabWorkingState } from "../../../src/ui/chat-tab-state";
import { chatTab, chatViewHarness } from "../../helpers/chat-view-harness";

describe("ChatView async lifecycle", () => {
  it("clears an armed queued prompt when the session changes", async () => {
    const sendPrompt = vi.fn(async () => {});
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      inputEl: { value: "stale queued draft" },
      service: { isStreaming: () => false, isTurnInFlight: () => false, getSessionSwapState: () => "live", sendPrompt },
      activeTabIndex: 0,
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
    }) as ChatViewHarness & {
      statusEl: { setText: ReturnType<typeof vi.fn> };
      renderChips: ReturnType<typeof vi.fn>;
      syncChrome: ReturnType<typeof vi.fn>;
    };

    view.resetSessionUiState({ queuedPrompt: true });
    expect(view.tabs[0].state.queuedPromptArmed).toBe(false);

    await view.flushQueuedPromptIfReady();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("keeps the queued chip in step with an input event the plugin dispatched itself", () => {
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      chromeOwner: { syncSendAvailability: vi.fn() },
      composerOwner: { pendingChipPreview: "see @No" },
      renderChips: vi.fn(),
    }) as unknown as { renderChips: ReturnType<typeof vi.fn>; reconcileQueuedInput(value: string, event: Event): void };

    // Picking a mention sends a plain Event, which has none of Obsidian's UI event helpers.
    view.reconcileQueuedInput("see @Note.md ", new Event("input"));
    expect(view.renderChips).toHaveBeenCalledTimes(1);

    // An IME composition still waits for its last event.
    view.reconcileQueuedInput("see @Note.md に", Object.assign(new Event("input"), { isComposing: true }));
    expect(view.renderChips).toHaveBeenCalledTimes(1);
  });

  it("cancels the queue when the draft text is cleared, and keeps it while text remains", () => {
    vi.stubGlobal("InputEvent", class {});
    const typing = { instanceOf: () => false } as unknown as UIEvent;
    const make = () =>
      chatViewHarness({
        state: { queuedPromptArmed: true },
        chromeOwner: { syncSendAvailability: vi.fn() },
        composerOwner: { pendingChipPreview: "queued text" },
        statusEl: { setText: vi.fn() },
        renderChips: vi.fn(),
        syncChrome: vi.fn(),
      }) as unknown as {
        tabs: { state: ChatTabWorkingState }[];
        reconcileQueuedInput: (value: string, event: UIEvent) => void;
      };

    const edited = make();
    edited.reconcileQueuedInput("queued text, edited", typing);
    expect(edited.tabs[0].state.queuedPromptArmed).toBe(true);

    const cleared = make();
    cleared.reconcileQueuedInput("   ", typing);
    expect(cleared.tabs[0].state.queuedPromptArmed).toBe(false);
    vi.unstubAllGlobals();
  });

  it("propagates a failed delete so the history list can restore the row", async () => {
    const failure = new Error("delete failed");
    const view = chatViewHarness({
      service: {
        getSessionInfo: () => ({ path: "sessions/a.jsonl" }),
        deleteSession: async () => {
          throw failure;
        },
      },
      activeTabIndex: 0,
      state: { queuedPromptArmed: true },
      inputEl: { value: "" },
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
    }) as { deleteSessionFromList: (path: string) => Promise<void> };

    await expect(view.deleteSessionFromList("sessions/a.jsonl")).rejects.toBe(failure);
  });

  it("does not flush a queued prompt while the session swap is not live", async () => {
    const sendPrompt = vi.fn(async () => {});
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      inputEl: { value: "stale queued draft" },
      service: {
        isStreaming: () => false, isTurnInFlight: () => false,
        getSessionSwapState: () => "activating",
      },
      activeTabIndex: 0,
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
      sendPrompt,
    }) as ChatViewHarness & {
      flushQueuedPromptIfReady: () => Promise<void>;
    };

    await view.flushQueuedPromptIfReady();

    expect(sendPrompt).not.toHaveBeenCalled();
    expect(view.tabs[0].state.queuedPromptArmed).toBe(true);
  });

  it("flushes the queued prompt once the session swap is live", async () => {
    const sendPrompt = vi.fn(async () => {});
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      inputEl: { value: "queued draft" },
      service: {
        isStreaming: () => false, isTurnInFlight: () => false,
        getSessionSwapState: () => "live",
      },
      activeTabIndex: 0,
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
      sendPrompt,
    }) as ChatViewHarness & {
      flushQueuedPromptIfReady: () => Promise<void>;
    };

    await view.flushQueuedPromptIfReady();

    expect(sendPrompt).toHaveBeenCalledWith("queued draft");
    expect(view.tabs[0].state.queuedPromptArmed).toBe(false);
  });

  it.each([
    ["/new", "handleSlashCommand", "/new"],
    ["# Prefer short answers", "captureInlineInstruction", "Prefer short answers"],
  ])("routes queued %s like a typed one, not to the model", async (draft, handler, argument) => {
    const sendPrompt = vi.fn(async () => {});
    const handlers = {
      handleSlashCommand: vi.fn(async () => true),
      captureInlineInstruction: vi.fn(async () => {}),
    };
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      inputEl: { value: draft },
      service: { isStreaming: () => false, isTurnInFlight: () => false, getSessionSwapState: () => "live" },
      activeTabIndex: 0,
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
      sendPrompt,
      actionsOwner: { handleSlashCommand: handlers.handleSlashCommand },
    }) as { flushQueuedPromptIfReady: () => Promise<void>; turn: Record<string, unknown> };
    if (handler === "captureInlineInstruction") view.turn.captureInlineInstruction = handlers.captureInlineInstruction;

    await view.flushQueuedPromptIfReady();

    expect(handlers[handler as keyof typeof handlers]).toHaveBeenCalledWith(argument);
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("rejects a bare # instead of sending it to the model", async () => {
    const sendPrompt = vi.fn(async () => {});
    const renderErrorMessage = vi.fn();
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      inputEl: { value: "#" },
      service: { isStreaming: () => false, isTurnInFlight: () => false, getSessionSwapState: () => "live" },
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
      sendPrompt,
      renderErrorMessage,
    }) as { flushQueuedPromptIfReady: () => Promise<void> };

    await view.flushQueuedPromptIfReady();

    expect(renderErrorMessage).toHaveBeenCalledWith("Add instruction text after #.");
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("clears a queued prompt before deleting the active session", async () => {
    const deleteSession = vi.fn(async () => {});
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
      service: {
        getSessionInfo: () => ({ path: "sessions/active.jsonl" }),
        deleteSession,
      },
      activeTabIndex: 0,
    }) as ChatViewHarness & {
      deleteSessionFromList: (path: string) => Promise<void>;
    };

    await view.deleteSessionFromList("sessions/active.jsonl");

    expect(view.tabs[0].state.queuedPromptArmed).toBe(false);
    expect(deleteSession).toHaveBeenCalledWith("sessions/active.jsonl");
  });

  it("clears a queued prompt before clearing all sessions", async () => {
    const clearSessions = vi.fn(async () => ({ deleted: ["sessions/active.jsonl"], visible: ["sessions/active.jsonl"] }));
    const view = chatViewHarness({
      state: { queuedPromptArmed: true },
      statusEl: { setText: vi.fn() },
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
      service: { clearSessions },
      activeTabIndex: 0,
    }) as ChatViewHarness & {
      clearAllSessions: () => Promise<number>;
    };

    await view.clearAllSessions();

    expect(view.tabs[0].state.queuedPromptArmed).toBe(false);
    expect(clearSessions).toHaveBeenCalledTimes(1);
  });

  it("does not send a prompt prepared for a different session", async () => {
    let sessionToken = "session-a";
    const sendPrompt = vi.fn(async () => {});
    const reportSessionChanged = vi.fn();
    const inputEl = { value: "", style: {} as Record<string, string>, scrollHeight: 0, setSelectionRange: vi.fn() };
    const renderOutgoingUserMessage = vi.fn();
    const view = chatViewHarness({
      app: {},
      activeNotePath: null,
      closed: false,
      activeTabIndex: 0,
      inputEl,
      clearEmptyState: vi.fn(),
      renderOutgoingUserMessage,
      showServiceError: vi.fn(),
      // Restoring the unsent text goes through the composer, which syncs chrome and hides the menu (#579).
      syncChrome: vi.fn(),
      menu: { hide: vi.fn() },
    }) as ChatViewHarness;
    const service: FakeService = {
      // Sampled right before the context build: another session takes over
      // while the context is being built.
      queuedUserTexts: vi.fn(() => []),
      getMessages: vi.fn(() => {
        sessionToken = "session-b";
        return [];
      }),
      isPathIgnored: vi.fn(() => false),
      supportsImages: vi.fn(() => false),
      getSessionToken: () => sessionToken,
      reportSessionChanged,
      getActiveProfile: () => ({ id: "openrouter" }),
      initialize: vi.fn(async () => {}),
      sendPrompt,
    };
    view.tabs = [chatTab(service)];

    await view.sendPrompt("stale prompt");

    expect(sendPrompt).not.toHaveBeenCalled();
    expect(reportSessionChanged).toHaveBeenCalledTimes(1);
    // The send did not happen, so its text is back in the composer.
    expect(inputEl.value).toBe("stale prompt");
    // And no bubble was rendered for a send that never started (#579).
    expect(renderOutgoingUserMessage).not.toHaveBeenCalled();
  });

  it("renders the outgoing bubble only when the service accepts the send (#579)", async () => {
    let onAccepted: (() => void) | undefined;
    // A blocked service resolves without invoking the acceptance callback.
    const sendPrompt = vi.fn(async (_prompt: string, _images: unknown[], _token?: string, accepted?: () => void) => {
      onAccepted = accepted;
    });
    const renderOutgoingUserMessage = vi.fn();
    const inputEl = { value: "", style: {} as Record<string, string>, scrollHeight: 0, setSelectionRange: vi.fn() };
    const view = chatViewHarness({
      app: {},
      activeNotePath: null,
      closed: false,
      activeTabIndex: 0,
      inputEl,
      clearEmptyState: vi.fn(),
      renderOutgoingUserMessage,
      renderChips: vi.fn(),
      showServiceError: vi.fn(),
      syncChrome: vi.fn(),
      menu: { hide: vi.fn() },
    }) as ChatViewHarness;
    const service: FakeService = {
      queuedUserTexts: vi.fn(() => []),
      getMessages: vi.fn(() => []),
      isPathIgnored: vi.fn(() => false),
      supportsImages: vi.fn(() => false),
      getSessionToken: () => "session-a",
      reportSessionChanged: vi.fn(),
      getActiveProfile: () => ({ id: "openrouter" }),
      initialize: vi.fn(async () => {}),
      sendPrompt,
    };
    view.tabs = [chatTab(service)];

    await view.sendPrompt("hello there");

    expect(renderOutgoingUserMessage).not.toHaveBeenCalled();
    onAccepted?.();
    expect(renderOutgoingUserMessage).toHaveBeenCalledTimes(1);
    expect(renderOutgoingUserMessage).toHaveBeenCalledWith("hello there", [], [], true, 0);
  });

  it("sends the first prompt when a fresh service creates its session during initialization", async () => {
    let sessionToken = ":0";
    let initialized = false;
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const delivered: string[] = [];
    const reportSessionChanged = vi.fn();
    const initialize = vi.fn(async () => {
      if (initialized) return;
      await initGate;
      initialized = true;
      sessionToken = "sessions/new:1";
    });
    const sendPrompt = vi.fn(async (prompt: string, _images: unknown[], expectedSessionToken?: string, onAccepted?: () => void) => {
      // Mirrors AgentService.sendPrompt: the service initializes before the
      // prompt turn compares the expected token.
      if (!initialized) await initialize();
      if (expectedSessionToken !== undefined && expectedSessionToken !== sessionToken) {
        reportSessionChanged();
        return;
      }
      onAccepted?.();
      delivered.push(prompt);
    });
    const inputEl = { value: "", style: {} as Record<string, string>, scrollHeight: 0 };
    const view = chatViewHarness({
      app: {},
      activeNotePath: null,
      closed: false,
      activeTabIndex: 0,
      inputEl,
      renderChips: vi.fn(),
      clearEmptyState: vi.fn(),
      renderOutgoingUserMessage: vi.fn(),
      showServiceError: vi.fn(),
    }) as ChatViewHarness;
    const service: FakeService = {
      queuedUserTexts: vi.fn(() => []),
      getMessages: vi.fn(() => []),
      isPathIgnored: vi.fn(() => false),
      supportsImages: vi.fn(() => false),
      getSessionToken: () => sessionToken,
      reportSessionChanged,
      getActiveProfile: () => ({ id: "openrouter" }),
      initialize,
      sendPrompt,
    };
    view.tabs = [chatTab(service)];

    const send = view.sendPrompt("first prompt");
    releaseInit();
    await send;

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("first prompt");
    expect(reportSessionChanged).not.toHaveBeenCalled();
    expect(inputEl.value).toBe("");
  });

  it("does not deliver steering prepared for a different session", async () => {
    let sessionToken = "session-a";
    const steerPrompt = vi.fn(async () => {});
    const reportSessionChanged = vi.fn();
    const inputEl = { value: "", style: {} as Record<string, string>, scrollHeight: 0, setSelectionRange: vi.fn() };
    const view = chatViewHarness({
      app: {},
      activeNotePath: null,
      closed: false,
      activeTabIndex: 0,
      inputEl,
      clearEmptyState: vi.fn(),
      showServiceError: vi.fn(),
      statusEl: { setText: vi.fn() },
      // Restoring the undelivered steering goes through the composer (#579).
      syncChrome: vi.fn(),
      menu: { hide: vi.fn() },
    }) as ChatViewHarness & {
      steerActiveTurn: (text: string) => Promise<void>;
      statusEl: { setText: ReturnType<typeof vi.fn> };
    };
    const service: FakeService = {
      // Sampled right before the context build: another session takes over
      // while the context is being built.
      queuedUserTexts: vi.fn(() => []),
      getMessages: vi.fn(() => {
        sessionToken = "session-b";
        return [];
      }),
      isPathIgnored: vi.fn(() => false),
      supportsImages: vi.fn(() => false),
      getSessionToken: () => sessionToken,
      reportSessionChanged,
      getActiveProfile: () => ({ id: "openrouter" }),
      initialize: vi.fn(async () => {}),
      steerPrompt,
      sendPrompt: vi.fn(async () => {}),
    };
    view.tabs = [chatTab(service)];

    await view.steerActiveTurn("stale steering");

    expect(steerPrompt).not.toHaveBeenCalled();
    expect(reportSessionChanged).toHaveBeenCalledTimes(1);
    expect(inputEl.value).toBe("stale steering");
  });

  it("does not touch active tab service after the view closes during send", async () => {
    const inputEl = { value: "", style: {} as Record<string, string>, scrollHeight: 0 };
    const view = chatViewHarness({
      app: {},
      activeNotePath: null,
      closed: false,
      activeTabIndex: 0,
      inputEl,
      clearEmptyState: vi.fn(),
      renderOutgoingUserMessage: vi.fn(),
      showServiceError: vi.fn(),
    }) as ChatViewHarness;

    const service: FakeService = {
      queuedUserTexts: vi.fn(() => []),
      getMessages: vi.fn(() => []),
      isPathIgnored: vi.fn(() => false),
      supportsImages: vi.fn(() => false),
      getSessionToken: () => "session-a",
      reportSessionChanged: vi.fn(),
      getActiveProfile: () => ({ id: "openrouter" }),
      initialize: vi.fn(async () => {}),
      sendPrompt: vi.fn(async () => {
        view.closed = true;
        view.tabs = [];
      }),
    };
    view.tabs = [chatTab(service)];

    await expect(view.sendPrompt("hello")).resolves.toBeUndefined();
    expect(view.showServiceError).not.toHaveBeenCalled();
  });

  it("SavedTabs.reset restores unread phase and ChatActions deduplicates concurrent loadSession and cancels restoreTabs on close", async () => {
    const { SavedTabs } = await import("../../../src/ui/view-tab-state");
    const { ChatActions } = await import("../../../src/ui/chat-actions");
    const restore = vi.fn(async () => {});
    const saved = new SavedTabs({ tabs: () => ({ allTabs: () => [], activeIndexValue: 0 } as never), restore, save: vi.fn() });
    await saved.load({ openTabs: ["a.jsonl"], activeTab: 0 });
    await saved.load({ openTabs: ["b.jsonl"], activeTab: 0 });
    expect(restore).toHaveBeenCalledTimes(1);
    saved.reset();
    await saved.load({ openTabs: ["b.jsonl"], activeTab: 0 });
    expect(restore).toHaveBeenCalledTimes(2);

    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const loadSession = vi.fn(async () => { await loadGate; });
    let closed = false;
    const listSessions = vi.fn(async () => {
      closed = true;
      return [{ path: "a.jsonl", messageCount: 2 }];
    });
    const fakeService = {
      getSessionInfo: () => ({ path: "other.jsonl", messageCount: 0 }),
      getMessages: () => [],
      isStreaming: () => false,
      loadSession,
      listSessions,
    };
    const tabs = { allTabs: () => [{ service: fakeService }], activeIndexValue: 0, findIndex: () => -1, addTabWith: vi.fn() };
    const actions = new ChatActions({
      slashCtx: () => ({} as never),
      service: () => fakeService as never,
      tabs: () => tabs as never,
      switchToTab: vi.fn(async () => {}),
      loadConversation: async (fn) => { await fn(); },
      clearQueuedPrompt: vi.fn(),
      clearEmptyState: vi.fn(),
      isClosed: () => closed,
      openGeneration: () => 1,
      renderErrorMessage: vi.fn(),
      renderInfoMessage: vi.fn(),
    });

    const first = actions.loadSession("a.jsonl");
    const second = actions.loadSession("a.jsonl");
    releaseLoad();
    await Promise.all([first, second]);
    expect(loadSession).toHaveBeenCalledTimes(1);

    await actions.restoreTabs({ openTabs: ["a.jsonl"], activeTab: 0 });
    expect(loadSession).toHaveBeenCalledTimes(1);
  });

  it("SavedTabs.reset during an in-flight load prevents stale finally from marking phase live", async () => {
    const { SavedTabs } = await import("../../../src/ui/view-tab-state");
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    const restore = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await firstGate;
    });
    const saved = new SavedTabs({ tabs: () => ({ allTabs: () => [], activeIndexValue: 0 } as never), restore, save: vi.fn() });
    const first = saved.load({ openTabs: ["a.jsonl"], activeTab: 0 });
    saved.reset();
    releaseFirst();
    await first;
    await saved.load({ openTabs: ["b.jsonl"], activeTab: 0 });
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it("ChatActions deduplicates overlapping restoreTabs and shares loadingPaths with loadSession", async () => {
    const { ChatActions } = await import("../../../src/ui/chat-actions");
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
    const loaded: string[] = [];
    const fakeService = {
      getSessionInfo: () => ({ path: "empty.jsonl", messageCount: 0 }),
      getMessages: () => [],
      isStreaming: () => false,
      loadSession: vi.fn(async (path: string) => { loaded.push(path); }),
      listSessions: vi.fn(async () => {
        await listGate;
        return [{ path: "a.jsonl", messageCount: 2 }];
      }),
    };
    const tabs = { allTabs: () => [{ service: fakeService }], activeIndexValue: 0, findIndex: () => -1, addTabWith: vi.fn() };
    const actions = new ChatActions({
      slashCtx: () => ({} as never),
      service: () => fakeService as never,
      tabs: () => tabs as never,
      switchToTab: vi.fn(async () => {}),
      loadConversation: async (fn) => { await fn(); },
      clearQueuedPrompt: vi.fn(),
      clearEmptyState: vi.fn(),
      isClosed: () => false,
      openGeneration: () => 1,
      renderErrorMessage: vi.fn(),
      renderInfoMessage: vi.fn(),
    });
    const r1 = actions.restoreTabs({ openTabs: ["a.jsonl"], activeTab: 0 });
    const r2 = actions.restoreTabs({ openTabs: ["a.jsonl"], activeTab: 0 });
    releaseList();
    await Promise.all([r1, r2]);
    expect(loaded).toEqual(["a.jsonl"]);
  });

  it("loads a saved tab in a reopened view while its earlier life still loads the same conversation", async () => {
    const { ChatActions } = await import("../../../src/ui/chat-actions");
    const releases: Array<() => void> = [];
    const serviceOf = () => ({
      getSessionInfo: () => ({ path: "empty.jsonl", messageCount: 0 }),
      getMessages: () => [],
      isStreaming: () => false,
      loadSession: vi.fn(() => new Promise<void>((resolve) => releases.push(resolve))),
      listSessions: async () => [{ path: "a.jsonl", messageCount: 2 }],
    });
    const [closed, open] = [serviceOf(), serviceOf()];
    let generation = 1;
    const service = () => (generation === 1 ? closed : open);
    const actions = new ChatActions({
      slashCtx: () => ({} as never),
      service: () => service() as never,
      tabs: () => ({ allTabs: () => [{ service: service() }], activeIndexValue: 0, findIndex: () => -1, addTabWith: vi.fn() }) as never,
      switchToTab: vi.fn(async () => {}),
      loadConversation: async (fn) => { await fn(); },
      clearQueuedPrompt: vi.fn(),
      clearEmptyState: vi.fn(),
      isClosed: () => false,
      openGeneration: () => generation,
      renderErrorMessage: vi.fn(),
      renderInfoMessage: vi.fn(),
    });
    const state = { openTabs: ["a.jsonl"], activeTab: 0 };
    const earlier = actions.restoreTabs(state);
    await vi.waitFor(() => expect(closed.loadSession).toHaveBeenCalledTimes(1));
    generation = 2;
    const reopened = actions.restoreTabs(state);
    await vi.waitFor(() => expect(open.loadSession).toHaveBeenCalledTimes(1));
    // The load of the closed view ends first; the path still belongs to the new one.
    releases[0]();
    await earlier;
    await actions.loadSession("a.jsonl");
    expect(open.loadSession).toHaveBeenCalledTimes(1);
    releases[1]();
    await reopened;
  });

  it("restores the tabs of a reopened view while the restore of its earlier life still waits for the disk", async () => {
    const { ChatActions } = await import("../../../src/ui/chat-actions");
    const releases: Array<() => void> = [];
    const loaded: string[] = [];
    const fakeService = {
      getSessionInfo: () => ({ path: "empty.jsonl", messageCount: 0 }),
      getMessages: () => [],
      isStreaming: () => false,
      loadSession: vi.fn(async (path: string) => { loaded.push(path); }),
      listSessions: vi.fn(async () => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return [{ path: "a.jsonl", messageCount: 2 }];
      }),
    };
    const tabs = { allTabs: () => [{ service: fakeService }], activeIndexValue: 0, findIndex: () => -1, addTabWith: vi.fn() };
    let generation = 1;
    const actions = new ChatActions({
      slashCtx: () => ({} as never),
      service: () => fakeService as never,
      tabs: () => tabs as never,
      switchToTab: vi.fn(async () => {}),
      loadConversation: async (fn) => { await fn(); },
      clearQueuedPrompt: vi.fn(),
      clearEmptyState: vi.fn(),
      isClosed: () => false,
      openGeneration: () => generation,
      renderErrorMessage: vi.fn(),
      renderInfoMessage: vi.fn(),
    });
    const state = { openTabs: ["a.jsonl"], activeTab: 0 };
    const earlier = actions.restoreTabs(state);
    generation = 2;
    const reopened = actions.restoreTabs(state);
    expect(releases).toHaveLength(2);
    releases[0]();
    await earlier;
    expect(loaded).toEqual([]);
    // The earlier restore ended: the one of the reopened view still blocks a third.
    await actions.restoreTabs(state);
    expect(releases).toHaveLength(2);
    releases[1]();
    await reopened;
    expect(loaded).toEqual(["a.jsonl"]);
  });
});

interface FakeService {
  getMessages: () => unknown[];
  queuedUserTexts: () => string[];
  isPathIgnored: (path: string) => boolean;
  supportsImages: () => boolean;
  getSessionSwapState?: () => string;
  getSessionToken?: () => string;
  reportSessionChanged?: () => void;
  getActiveProfile?: () => { id: string; lost?: string };
  initialize?: () => Promise<void>;
  steerPrompt?: (prompt: string, images: unknown[], expectedSessionToken?: string) => Promise<void>;
  sendPrompt: (prompt: string, images: unknown[], expectedSessionToken?: string) => Promise<void>;
}

interface ChatViewHarness {
  tabs: Array<{ service: FakeService; state: ChatTabWorkingState }>;
  closed: boolean;
  sendPrompt: (text: string) => Promise<void>;
  showServiceError: ReturnType<typeof vi.fn>;
  resetSessionUiState: (options: { queuedPrompt?: boolean }) => void;
  flushQueuedPromptIfReady: () => Promise<void>;
}
