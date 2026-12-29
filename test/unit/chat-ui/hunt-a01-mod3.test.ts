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
import { FakeApp } from "../../helpers/fake-vault";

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
  supportsImages?: boolean | (() => boolean);
  isLive?: () => boolean;
}

function harness(opts: HarnessOpts = {}) {
  const fakeApp = new FakeApp();
  const state = freshChatTabState();
  if (opts.attachments) state.attachments = [...opts.attachments];
  const input = { value: opts.inputValue ?? "" } as unknown as HTMLTextAreaElement & { value: string };
  let streaming = opts.streaming ?? false;
  const inFlight = opts.inFlight ?? false;
  let editIndex: number | null = opts.editIndex ?? null;
  const statusTexts: string[] = [];
  const renderErrorMessage = vi.fn();
  const renderOutgoingUserMessage = vi.fn();
  const showServiceError = vi.fn();

  const service = {
    isStreaming: () => streaming,
    isTurnInFlight: () => inFlight,
    initialize: opts.initialize ?? (async () => {}),
    getSessionToken: () => 1,
    getMessages: () => opts.messages ?? [],
    queuedUserTexts: () => [],
    isPathIgnored: () => false,
    supportsImages: () => (typeof opts.supportsImages === "function" ? opts.supportsImages() : (opts.supportsImages ?? false)),
    sendPrompt: opts.sendPrompt ?? vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); }),
    steerPrompt: opts.steerPrompt ?? vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); }),
    truncateMessages: vi.fn(async () => 1),
    getActiveProfile: () => ({ id: "openrouter" }),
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
    app: fakeApp as unknown as App,
    service: () => service as unknown as AgentService,
    activeTab: () => tab,
    state: () => state,
    isLiveTab: () => opts.isLive?.() ?? true,
    isRestoring: () => false,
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
    showServiceError,
    scrollToBottom: vi.fn(),
    renderChips: vi.fn(),
    syncChrome: vi.fn(),
  } as unknown as ChatTurnDeps;
  const turn = new ChatTurn(deps);
  holder.turn = turn;
  return {
    showServiceError, app: fakeApp, turn, service, composer, state, input, statusTexts, renderErrorMessage, renderOutgoingUserMessage,
    getEditIndex: () => editIndex,
    setStreaming: (v: boolean) => { streaming = v; },
  };
}

const user = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage);
const assistant = (): AgentMessage => ({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 } as unknown as AgentMessage);

describe("hunt M2 subagent picker draft", () => {
  it("A01-M2: clicking a picker row does not overwrite an unsent draft", () => {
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
  it("A01-M20: skips a subagent report when picking the last user turn", async () => {
    const report = `<subagent_report id="c1" agent="explorer" status="done" call="t1">\nchild findings\n</subagent_report>`;
    const h = harness({ messages: [user("real question"), assistant(), user(report), assistant()] });
    await h.turn.retryLast();
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect((h.service.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("real question");
  });

  it("A01-M20: skips a compaction summary when picking the last user turn", async () => {
    const summary = buildSummaryMessage("folded summary", 3);
    const h = harness({ messages: [user("real question"), assistant(), summary, assistant()] });
    await h.turn.retryLast();
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect((h.service.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("real question");
  });
});

describe("hunt M11 edit-resend staged chips", () => {
  it("A01-M11: does not consume chips staged for the next message", async () => {
    const h = harness({ inputValue: "edited A", editIndex: 0, attachments: ["Notes/B.md"] });
    await h.app.vault.create("Notes/B.md", "CHIP-B-BODY");
    await h.turn.submit("enter");
    expect((h.service.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][0]).not.toContain("CHIP-B-BODY");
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
  it("A01-M14: a throwing preparation shows an error instead of rejecting silently", async () => {
    const h = harness({ initialize: async () => { throw new Error("storage full"); } });
    await expect(h.turn.sendPrompt("hello")).resolves.toBeUndefined();
    expect(h.renderErrorMessage).toHaveBeenCalledWith(expect.stringContaining("storage full"));
  });

  it("A01-M14: the prompt runtime captures refresh failures as the service error", async () => {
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
      notifyChange: () => {},
    });
    let ran = false;
    await expect(runtime.run(async () => { ran = true; })).resolves.toBeUndefined();
    expect(ran).toBe(false);
    expect(errors.join(" ")).toContain("storage full");
  });
});

describe("G3 more: image notice", () => {
  const noticed = (h: ReturnType<typeof harness>): string[] =>
    (h.renderErrorMessage as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0]));

  it("A01-M12: names the image that was not sent, and still sends the text", async () => {
    const h = harness({ attachments: ["Pics/a.png", "Notes/B.md"] });
    await h.turn.sendPrompt("look");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(noticed(h)).toEqual(["Image not sent: Pics/a.png. The current model cannot read images, so only the text was sent."]);
  });

  it("A01-M12: a steered send also names the image that was not sent", async () => {
    const h = harness({ attachments: ["Pics/a.png"], streaming: true });
    await h.turn.steerActiveTurn("look");
    expect(h.service.steerPrompt).toHaveBeenCalledTimes(1);
    expect(noticed(h)).toEqual(["Image not sent: Pics/a.png. The current model cannot read images, so only the text was sent."]);
  });

  it("A01-M12: the notice follows what was prepared when the model's support flips after preparing", async () => {
    let calls = 0;
    const h = harness({ attachments: ["Pics/a.png"], supportsImages: () => calls++ > 0 });
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual(["Image not sent: Pics/a.png. The current model cannot read images, so only the text was sent."]);
    let seen = 0;
    const g = harness({ attachments: ["Pics/a.png"], supportsImages: () => seen++ === 0 });
    await g.turn.sendPrompt("look");
    expect(noticed(g)).toEqual([]);
  });

  it("A01-M12: a real image file named like a folder chip is announced", async () => {
    const h = harness({ attachments: ["folder:Pics.png"] });
    await h.app.vault.create("folder:Pics.png", "x");
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual(["Image not sent: folder:Pics.png. The current model cannot read images, so only the text was sent."]);
  });

  it("A01-M12: a send that is never accepted does not announce anything", async () => {
    const h = harness({ attachments: ["Pics/a.png"], sendPrompt: vi.fn(async () => {}) });
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual([]);
  });

  it("lists every image that was not sent", async () => {
    const h = harness({ attachments: ["Pics/a.png", "Pics/b.jpg"] });
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual(["Image not sent: Pics/a.png, Pics/b.jpg. The current model cannot read images, so only the text was sent."]);
  });

  it("says nothing when the model can read images", async () => {
    const h = harness({ attachments: ["Pics/a.png"], supportsImages: true });
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual([]);
  });

  it("says nothing for a note chip", async () => {
    const h = harness({ attachments: ["Notes/B.md"] });
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual([]);
  });

  it("says nothing for a folder chip whose name ends like an image", async () => {
    const h = harness({ attachments: ["folder:Pics.png"] });
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual([]);
  });

  it("says nothing when the tab is no longer the live one", async () => {
    let live = true;
    const h = harness({ attachments: ["Pics/a.png"], isLive: () => live });
    (h.service.sendPrompt as ReturnType<typeof vi.fn>).mockImplementation(async (...args: unknown[]) => {
      live = false;
      (args[3] as () => void)();
    });
    await h.turn.sendPrompt("look");
    expect(noticed(h)).toEqual([]);
  });

  it("says nothing for a text-selection chip and does not throw", async () => {
    const chip = { type: "text", id: "t1", label: "Selection", text: "picked words" };
    const h = harness({ supportsImages: false });
    h.state.attachments = [chip as never];
    await h.turn.sendPrompt("look");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(noticed(h)).toEqual([]);
  });

  it("A01-M14: a preparation error in a background tab is not shown in the live transcript", async () => {
    let live = true;
    const h = harness({ isLive: () => live, initialize: async () => { live = false; throw new Error("storage full"); } });
    await h.turn.sendPrompt("hello");
    expect(noticed(h)).toEqual([]);
  });

  it("A01-M14: a preparation error is shown once and the service error is not asked for", async () => {
    const h = harness({ initialize: async () => { throw new Error("storage full"); } });
    await h.turn.sendPrompt("hello");
    expect(noticed(h)).toEqual(["storage full"]);
    expect(h.showServiceError).not.toHaveBeenCalled();
    expect(h.input.value).toBe("hello");
  });
});

describe("G3 more: edit-resend of a #-led turn", () => {
  it("A01-M21: a # text in edit mode rewinds and resends, it is not captured as an instruction", async () => {
    const h = harness({ inputValue: "# keep this", editIndex: 1 });
    await h.turn.submit("enter");
    expect(h.service.truncateMessages).toHaveBeenCalledTimes(1);
    expect((h.service.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain("# keep this");
  });
});

describe("G3 more: # instruction slot", () => {
  it("A01-M13: a # instruction that sends no prompt gives its bubble slot back", async () => {
    const release = vi.fn();
    const h = harness({});
    (h.renderOutgoingUserMessage as ReturnType<typeof vi.fn>).mockReturnValue(release);
    (h.service as unknown as { invokeInstruction: () => Promise<void> }).invokeInstruction = async () => {};
    await h.turn.captureInlineInstruction("remember this");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a # instruction typed while its tab still opens runs in the session the tab gets", async () => {
    let token = 0;
    const h = harness({ initialize: async () => void (token = 1) });
    const invokeInstruction = vi.fn(async () => {});
    Object.assign(h.service, { getSessionToken: () => token, invokeInstruction });
    await h.turn.captureInlineInstruction("remember this");
    expect(invokeInstruction).toHaveBeenCalledWith("remember this", 1);
  });

  it("A01-M13: a # instruction whose call throws still gives the slot back", async () => {
    const release = vi.fn();
    const h = harness({});
    (h.renderOutgoingUserMessage as ReturnType<typeof vi.fn>).mockReturnValue(release);
    (h.service as unknown as { invokeInstruction: () => Promise<void> }).invokeInstruction = async () => { throw new Error("boom"); };
    await expect(h.turn.captureInlineInstruction("remember this")).rejects.toThrow("boom");
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("G3 more: agent picker draft", () => {
  function picker(draft: string) {
    const input = { value: draft, focus: vi.fn(), setSelectionRange: vi.fn() };
    let items: Array<{ onClick: () => void }> = [];
    const ctx = {
      service: { getSubagents: () => [{ name: "explorer", description: "a" }, { name: "writer", description: "b" }] },
      clearEmptyState: vi.fn(),
      renderActionList: (_t: string, _s: string, rows: Array<{ onClick: () => void }>) => { items = rows; },
      setComposerValue: (t: string) => { input.value = t; },
      inputEl: input,
    };
    showAgentList(ctx as unknown as SlashContext);
    return { input, click: (i: number) => items[i].onClick() };
  }

  it("A01-M2: reads the draft when the row is clicked, not when the list was built", () => {
    const p = picker("");
    p.input.value = "typed later";
    p.click(0);
    expect(p.input.value).toBe("/agent explorer typed later ");
  });

  it("trims the draft and ends with one space", () => {
    const p = picker("  fix it  ");
    p.click(0);
    expect(p.input.value).toBe("/agent explorer fix it ");
  });

  it("an empty draft gives the bare command", () => {
    const p = picker("");
    p.click(1);
    expect(p.input.value).toBe("/agent writer ");
  });

  it("a second click swaps the name and keeps the task", () => {
    const p = picker("fix it");
    p.click(0);
    p.click(1);
    expect(p.input.value).toBe("/agent writer fix it ");
  });

  it("a draft that starts with the command in other case or after spaces does not repeat it", () => {
    const upper = picker("/AGENT explorer fix");
    upper.click(1);
    expect(upper.input.value).toBe("/agent writer fix ");
    const spaced = picker("  /agent explorer fix");
    spaced.click(1);
    expect(spaced.input.value).toBe("/agent writer fix ");
  });

  it("text that only looks like the command word stays in the task", () => {
    const glued = picker("/agentxyz fix");
    glued.click(0);
    expect(glued.input.value).toBe("/agent explorer /agentxyz fix ");
    const mid = picker("please /agent x");
    mid.click(0);
    expect(mid.input.value).toBe("/agent explorer please /agent x ");
  });

  it("a draft that is only the command word does not repeat it", () => {
    const p = picker("/agent");
    p.click(0);
    expect(p.input.value).toBe("/agent explorer ");
  });
});

describe("G3 more: refresh failure", () => {
  it("A01-M14: tells the host the state changed after a refresh failure", async () => {
    let changed = 0;
    let failRefresh = true;
    const order: string[] = [];
    const runtime = new AgentPromptTurnRuntime({
      conversation: {
        requireAgent: () => ({ state: { isStreaming: false } }) as never,
        refreshConfiguration: async () => { if (failRefresh) throw new Error("storage full"); },
      },
      errors: { clearError: () => {}, setError: () => { order.push("setError"); }, setErrorMessage: () => {} },
      getSettings: () => DEFAULT_SETTINGS,
      hasApiKey: () => true,
      getSessionCostUsd: () => 0,
      maybeCompact: async () => undefined,
      notifyChange: () => { changed += 1; order.push("notifyChange"); },
    });
    await runtime.run(async () => {});
    expect(changed).toBeGreaterThan(0);
    // The error is set first, so the change notice renders it; the run's
    // final notice repaints after the in-flight flag clears.
    expect(order).toEqual(["setError", "notifyChange", "notifyChange"]);
    // The guard is released: the same runtime starts the next turn once the refresh works again.
    failRefresh = false;
    let ran = false;
    await runtime.run(async () => { ran = true; });
    expect(ran).toBe(true);
  });
});
