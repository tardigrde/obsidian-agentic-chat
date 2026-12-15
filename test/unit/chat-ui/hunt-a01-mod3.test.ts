import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";
import { showAgentList } from "../../../src/ui/slash/agents";
import type { SlashContext } from "../../../src/ui/slash/context";
import { AgentPromptTurnRuntime } from "../../../src/agent/prompt-turn-runtime";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { buildSummaryMessage } from "../../../src/agent/compaction";

interface HarnessOpts {
  inputValue?: string;
  editIndex?: number | null;
  attachments?: string[];
  streaming?: boolean;
  inFlight?: boolean;
  messages?: AgentMessage[];
  initialize?: () => Promise<void>;
  sendPrompt?: ReturnType<typeof vi.fn>;
  steerPrompt?: ReturnType<typeof vi.fn>;
}

function harness(opts: HarnessOpts = {}) {
  const state = freshChatTabState();
  if (opts.attachments) state.attachments = [...opts.attachments];
  const input = { value: opts.inputValue ?? "" } as unknown as HTMLTextAreaElement & { value: string };
  let streaming = opts.streaming ?? false;
  const inFlight = opts.inFlight ?? false;
  let editIndex: number | null = opts.editIndex ?? null;
  const statusTexts: string[] = [];
  const renderErrorMessage = vi.fn();
  const renderOutgoingUserMessage = vi.fn();

  const service = {
    isStreaming: () => streaming,
    isTurnInFlight: () => inFlight,
    initialize: opts.initialize ?? (async () => {}),
    getSessionToken: () => 1,
    getMessages: () => opts.messages ?? [],
    queuedUserTexts: () => [],
    isPathIgnored: () => false,
    supportsImages: () => false,
    sendPrompt: opts.sendPrompt ?? vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); }),
    steerPrompt: opts.steerPrompt ?? vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); }),
    truncateMessages: vi.fn(async () => 1),
    promptBlockReason: () => undefined,
    abort: vi.fn(() => { streaming = false; }),
    continueTurn: vi.fn(async () => {}),
    reportSessionChanged: vi.fn(),
  };
  const composer = {
    queueComposerPrompt: vi.fn(),
    pushHistory: vi.fn(),
    clearQueuedPrompt: vi.fn(),
    endEditing: vi.fn(() => { editIndex = null; }),
    setComposerValueQuiet: vi.fn((v: string) => { input.value = v; }),
    get editIndex() { return editIndex; },
  };
  const tab = { service, unsubscribe: () => {}, state } as unknown as ChatTab;
  const holder: { turn?: ChatTurn } = {};
  const deps = {
    app: { vault: { getAbstractFileByPath: () => null } } as unknown as App,
    service: () => service as unknown as AgentService,
    activeTab: () => tab,
    state: () => state,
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
    renderErrorMessage,
    renderOutgoingUserMessage,
    renderTranscript: vi.fn(),
    showServiceError: vi.fn(),
    scrollToBottom: vi.fn(),
    renderChips: vi.fn(),
    syncChrome: vi.fn(),
  } as unknown as ChatTurnDeps;
  const turn = new ChatTurn(deps);
  holder.turn = turn;
  return {
    turn, service, composer, state, input, statusTexts, renderErrorMessage, renderOutgoingUserMessage,
    getEditIndex: () => editIndex,
    setStreaming: (v: boolean) => { streaming = v; },
  };
}

const user = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage);
const assistant = (): AgentMessage => ({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 } as unknown as AgentMessage);

describe("hunt M2 subagent picker draft", () => {
  it.fails("A01-M2: clicking a picker row does not overwrite an unsent draft", () => {
    const input = { value: "my unsent draft", focus: vi.fn(), setSelectionRange: vi.fn() };
    let items: Array<{ onClick: () => void }> = [];
    const ctx = {
      service: { getSubagents: () => [{ name: "explorer", description: "looks around" }] },
      clearEmptyState: vi.fn(),
      renderActionList: (_t: string, _s: string, rows: Array<{ onClick: () => void }>) => { items = rows; },
      setComposerValue: (t: string) => { input.value = t; },
      inputEl: input,
    };
    showAgentList(ctx as unknown as SlashContext);
    items[0].onClick();
    expect(input.value).toContain("my unsent draft");
  });
});

describe("hunt M26 guarded edit submit", () => {
  it("A01-M26: a submit rejected by the in-flight guard keeps the edit state", async () => {
    const h = harness({ inputValue: "edited text", editIndex: 2, inFlight: true });
    await h.turn.submit("enter");
    expect(h.statusTexts.some((t) => t.includes("already starting"))).toBe(true);
    expect(h.getEditIndex()).toBe(2);
  });
});

describe("hunt M20 Ask again after reload", () => {
  it.fails("A01-M20: skips a subagent report when picking the last user turn", async () => {
    const report = `<subagent_report id="c1" agent="explorer" status="done" call="t1">\nchild findings\n</subagent_report>`;
    const h = harness({ messages: [user("real question"), assistant(), user(report), assistant()] });
    await h.turn.retryLast();
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect((h.service.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("real question");
  });

  it.fails("A01-M20: skips a compaction summary when picking the last user turn", async () => {
    const summary = buildSummaryMessage("folded summary", 3);
    const h = harness({ messages: [user("real question"), assistant(), summary, assistant()] });
    await h.turn.retryLast();
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect((h.service.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("real question");
  });
});

describe("hunt M11 edit-resend staged chips", () => {
  it.fails("A01-M11: does not consume chips staged for the next message", async () => {
    const h = harness({ inputValue: "edited A", editIndex: 0, attachments: ["Notes/B.md"] });
    await h.turn.submit("enter");
    expect(h.renderOutgoingUserMessage).toHaveBeenCalledTimes(1);
    const sentAttachments = (h.renderOutgoingUserMessage as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(sentAttachments).not.toContain("Notes/B.md");
    expect(h.state.attachments).toContain("Notes/B.md");
  });
});

describe("hunt M8 steer preparation and Stop", () => {
  it("A01-M8: a steer still preparing when Stop is pressed does not start a turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const steerPrompt = vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); });
    const h = harness({ inputValue: "steer text", streaming: true, initialize: () => gate, steerPrompt });
    const pending = h.turn.submit("enter");
    h.turn.stopActiveTurn();
    release();
    await pending;
    expect(steerPrompt).not.toHaveBeenCalled();
  });
});

describe("hunt M14 send errors during preparation", () => {
  it.fails("A01-M14: a throwing preparation shows an error instead of rejecting silently", async () => {
    const h = harness({ initialize: async () => { throw new Error("storage full"); } });
    await expect(h.turn.sendPrompt("hello")).resolves.toBeUndefined();
    expect(h.renderErrorMessage).toHaveBeenCalledWith(expect.stringContaining("storage full"));
  });

  it.fails("A01-M14: the prompt runtime captures refresh failures as the service error", async () => {
    const errors: string[] = [];
    const agent = { state: { isStreaming: false } };
    const runtime = new AgentPromptTurnRuntime({
      conversation: {
        requireAgent: () => agent as never,
        refreshConfiguration: async () => { throw new Error("storage full"); },
      },
      errors: {
        clearError: () => {},
        setError: (e: unknown) => { errors.push(e instanceof Error ? e.message : String(e)); },
        setErrorMessage: (m: string) => { errors.push(m); },
      },
      getSettings: () => DEFAULT_SETTINGS,
      hasApiKey: () => true,
      getSessionCostUsd: () => 0,
      maybeCompact: async () => undefined,
      consumeOverrides: () => {},
      notifyChange: () => {},
    });
    let ran = false;
    await expect(runtime.run(async () => { ran = true; })).resolves.toBeUndefined();
    expect(ran).toBe(false);
    expect(errors.join(" ")).toContain("storage full");
  });
});
