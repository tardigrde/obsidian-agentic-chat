import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

/**
 * One ChatTurn serves every tab of a view. The "a send is preparing" guard and the Stop count
 * belong to one tab: tab A preparing must not refuse tab B, and a Stop in B must not cancel A.
 */

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function makeTab(initialize: () => Promise<void> = async () => {}) {
  const state = freshChatTabState();
  const service = {
    isStreaming: () => false,
    isTurnInFlight: () => false,
    initialize,
    getSessionToken: () => 1,
    getSessionSwapState: () => "idle",
    getMessages: () => [],
    queuedUserTexts: () => [],
    isPathIgnored: () => false,
    supportsImages: () => false,
    sendPrompt: vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); }),
    steerPrompt: vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); }),
    promptBlockReason: () => undefined,
    abort: vi.fn(),
    reportSessionChanged: vi.fn(),
  };
  return { state, service, tab: { service, unsubscribe: () => {}, state } as unknown as ChatTab };
}

function harness(tabA: ReturnType<typeof makeTab>, tabB: ReturnType<typeof makeTab>) {
  const input = { value: "" } as unknown as HTMLTextAreaElement & { value: string };
  const statusTexts: string[] = [];
  let current = tabA;
  const composer = {
    queueComposerPrompt: vi.fn(),
    pushHistory: vi.fn(),
    clearQueuedPrompt: vi.fn(),
    endEditing: vi.fn(),
    setComposerValueQuiet: vi.fn((v: string) => { input.value = v; }),
    editIndex: null as number | null,
  };
  const holder: { turn?: ChatTurn } = {};
  const deps = {
    app: { vault: { getAbstractFileByPath: () => null } } as unknown as App,
    service: () => current.service as unknown as AgentService,
    activeTab: () => current.tab,
    state: () => current.state,
    isLiveTab: () => true,
    inputEl: () => input,
    statusEl: () => ({ setText: (t: string) => { statusTexts.push(t); } }) as unknown as HTMLElement,
    transcript: () => ({}),
    chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
    composer: () => composer,
    clearEmptyState: vi.fn(),
    effectiveActiveNote: () => null,
    handleSlashCommand: async () => false,
    sendPrompt: async (text: string) => holder.turn?.sendPrompt(text),
    renderErrorMessage: vi.fn(),
    renderOutgoingUserMessage: vi.fn(),
    renderTranscript: vi.fn(),
    showServiceError: vi.fn(),
    scrollToBottom: vi.fn(),
    renderChips: vi.fn(),
    syncChrome: vi.fn(),
  } as unknown as ChatTurnDeps;
  const turn = new ChatTurn(deps);
  holder.turn = turn;
  return { turn, input, statusTexts, switchTo: (tab: ReturnType<typeof makeTab>) => { current = tab; } };
}

describe("ChatTurn: the preparing guard and Stop belong to one tab", () => {
  it("a send preparing in tab A does not refuse a send in the idle tab B", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const a = makeTab(() => gateA);
    const b = makeTab();
    const h = harness(a, b);
    h.input.value = "from A";
    const sendingA = h.turn.submit("enter");
    await tick();
    h.switchTo(b);
    h.input.value = "from B";
    await h.turn.submit("enter");
    expect(b.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(h.statusTexts.join(" ")).not.toContain("already starting");
    releaseA();
    await sendingA;
    expect(a.service.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("a send preparing in tab A still refuses a second send in tab A", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const a = makeTab(() => gateA);
    const h = harness(a, makeTab());
    h.input.value = "first";
    const sendingA = h.turn.submit("enter");
    await tick();
    h.input.value = "second";
    await h.turn.submit("enter");
    expect(h.statusTexts.join(" ")).toContain("already starting");
    expect(a.service.sendPrompt).not.toHaveBeenCalled();
    releaseA();
    await sendingA;
    expect(a.service.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("a Stop pressed in tab B does not cancel a send still preparing in tab A", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const a = makeTab(() => gateA);
    const b = makeTab();
    const h = harness(a, b);
    h.input.value = "from A";
    const sendingA = h.turn.submit("enter");
    await tick();
    h.switchTo(b);
    h.turn.stopActiveTurn();
    releaseA();
    await sendingA;
    expect(b.service.abort).toHaveBeenCalledTimes(1);
    expect(a.service.sendPrompt).toHaveBeenCalledTimes(1);
  });
});
