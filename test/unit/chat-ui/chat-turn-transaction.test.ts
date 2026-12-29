import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";

/**
 * The ChatTurn send transaction: what a send keeps, restores and records when it is
 * accepted, blocked, cancelled or refused. Rows for the paths around the G3 fixes
 * A01-M1, M6, M8, M9, M10 and M26.
 */

interface Opts {
  inputValue?: string;
  messages?: AgentMessage[];
  initialize?: () => Promise<void>;
  accept?: boolean;
  blockReason?: () => string | undefined;
  lostProfile?: () => string | undefined;
  armed?: boolean;
  streaming?: boolean;
  inFlight?: boolean;
  live?: boolean;
  /** The active note the context preamble names, so the sent prompt differs from the typed text. */
  activeNote?: string | null;
  waitingReports?: number;
  vision?: boolean;
}

function harness(opts: Opts = {}) {
  const state = freshChatTabState();
  state.queuedPromptArmed = opts.armed ?? false;
  const input = { value: opts.inputValue ?? "" } as unknown as HTMLTextAreaElement & { value: string };
  let accept = opts.accept ?? true;
  let streaming = opts.streaming ?? false;
  let inFlight = opts.inFlight ?? false;
  const renderOutgoingUserMessage = vi.fn();
  const renderErrorMessage = vi.fn();
  const pickProfile = vi.fn();
  const renderTranscript = vi.fn();
  const statusTexts: string[] = [];
  let live = opts.live ?? true;
  const service = {
    isStreaming: () => streaming,
    isTurnInFlight: () => inFlight,
    initialize: opts.initialize ?? (async () => {}),
    getSessionToken: () => 1,
    getSessionSwapState: () => "idle",
    getMessages: () => opts.messages ?? [],
    queuedUserTexts: () => [],
    isPathIgnored: () => false,
    supportsImages: () => opts.vision ?? false,
    sendPrompt: vi.fn(async (...args: unknown[]) => { if (accept) (args[3] as ((n?: number) => void) | undefined)?.(opts.waitingReports); }),
    steerPrompt: vi.fn(async (...args: unknown[]) => { (args[3] as (() => void) | undefined)?.(); }),
    truncateMessages: vi.fn(async () => 1),
    getActiveProfile: () => ({ id: "work", lost: opts.lostProfile?.() }),
    promptBlockReason: opts.blockReason ?? (() => undefined),
    abort: vi.fn(),
    continueTurn: vi.fn(async () => {}),
    reportSessionChanged: vi.fn(),
  };
  const composer = {
    queueComposerPrompt: vi.fn(),
    pushHistory: vi.fn(),
    clearQueuedPrompt: vi.fn(),
    endEditing: vi.fn(),
    resumeEdit: vi.fn(),
    snapshotEdit: vi.fn((): (() => void) | null => composer.resumeEdit),
    editAttachments: [],
    setComposerValueQuiet: vi.fn((v: string) => { input.value = v; }),
    editIndex: null as number | null,
  };
  const tab = { service, unsubscribe: () => {}, state } as unknown as ChatTab;
  let currentTab = tab;
  const holder: { turn?: ChatTurn } = {};
  const deps = {
    app: { vault: { getAbstractFileByPath: () => null }, workspace: { iterateAllLeaves: () => undefined, getActiveViewOfType: () => null, activeEditor: null } } as unknown as App,
    service: () => service as unknown as AgentService,
    activeTab: () => currentTab,
    state: () => state,
    isLiveTab: (candidate: ChatTab) => candidate === currentTab && live,
    isRestoring: () => false,
    inputEl: () => input,
    statusEl: () => ({ setText: (t: string) => { statusTexts.push(t); } }) as unknown as HTMLElement,
    transcript: () => ({}),
    chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
    composer: () => composer,
    clearEmptyState: vi.fn(),
    effectiveActiveNote: () => opts.activeNote ?? null,
    handleSlashCommand: async () => false,
    sendPrompt: async (text: string) => holder.turn?.sendPrompt(text),
    renderErrorMessage,
    renderOutgoingUserMessage,
    renderTranscript,
    showServiceError: vi.fn(),
    pickProfile,
    scrollToBottom: vi.fn(),
    renderChips: vi.fn(),
    syncChrome: vi.fn(),
  } as unknown as ChatTurnDeps;
  const turn = new ChatTurn(deps);
  holder.turn = turn;
  return { turn, service, pickProfile, composer, state, input, statusTexts, renderErrorMessage, renderTranscript, renderOutgoingUserMessage, switchTab: (next: ChatTab) => { currentTab = next; }, setAccept: (v: boolean) => { accept = v; }, setStreaming: (v: boolean) => { streaming = v; }, setLive: (v: boolean) => { live = v; }, setInFlight: (v: boolean) => { inFlight = v; } };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const userMessage = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage);

describe("ChatTurn: a blocked edit-resend", () => {
  it("shows the reason, restores the edited text and leaves the conversation alone", async () => {
    const h = harness({ blockReason: () => "Add a key." });
    await h.turn.editAndResend(1, "edited");
    expect(h.renderErrorMessage).toHaveBeenCalledWith("Add a key.");
    expect(h.input.value).toBe("edited");
    expect(h.service.truncateMessages).not.toHaveBeenCalled();
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
  });

  it("treats a service that cannot answer (no live agent) as blocked, not as a crash", async () => {
    const h = harness({ blockReason: () => { throw new Error("No live agent."); } });
    await h.turn.editAndResend(1, "edited");
    expect(h.renderErrorMessage).toHaveBeenCalledWith("No live agent.");
    expect(h.input.value).toBe("edited");
    expect(h.service.truncateMessages).not.toHaveBeenCalled();
  });

  it("keeps the edited text when the rewind itself fails", async () => {
    const h = harness();
    h.service.truncateMessages.mockRejectedValueOnce(new Error("session changed"));
    await h.turn.editAndResend(1, "edited");
    expect(h.renderErrorMessage).toHaveBeenCalledWith("session changed");
    expect(h.input.value).toBe("edited");
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
  });

  // A01-M6b: the rewind cannot be undone, so everything that can stop a send comes before it.
  it.each([
    ["Stop is pressed", (h: ReturnType<typeof harness>) => h.turn.stopActiveTurn()],
    ["the tab stops being live", (h: ReturnType<typeof harness>) => h.setLive(false)],
  ])("does not rewind when %s while the send prepares", async (_name, interrupt) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ initialize: () => gate });
    const editing = h.turn.editAndResend(1, "edited");
    await tick();
    interrupt(h);
    release();
    await editing;
    expect(h.service.truncateMessages).not.toHaveBeenCalled();
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
  });

  it("does not rewind when preparing the prompt fails", async () => {
    const h = harness({ initialize: async () => { throw new Error("vault read failed"); } });
    await h.turn.editAndResend(1, "edited");
    expect(h.service.truncateMessages).not.toHaveBeenCalled();
    expect(h.renderErrorMessage).toHaveBeenCalledWith("vault read failed");
    expect(h.input.value).toBe("edited");
  });

  it("does not rewind when the send becomes blocked while it prepares", async () => {
    let reason: string | undefined;
    const h = harness({ blockReason: () => reason, initialize: async () => { reason = "Spend cap reached."; } });
    await h.turn.editAndResend(1, "edited");
    expect(h.service.truncateMessages).not.toHaveBeenCalled();
    expect(h.renderErrorMessage).toHaveBeenCalledWith("Spend cap reached.");
    expect(h.input.value).toBe("edited");
  });

  // RW-12: an image of the turn is not in the context block, so the edit must carry it over.
  it("resends the images of the edited turn", async () => {
    const image = { type: "image", data: "aGk=", mimeType: "image/png" };
    const turn = { role: "user", content: [{ type: "text", text: "look" }, image], timestamp: 1 } as AgentMessage;
    const h = harness({ messages: [turn], vision: true });
    await h.turn.editAndResend(0, "look again");
    expect(h.service.sendPrompt.mock.calls[0][1]).toEqual([image]);
  });

  // A01-M6a: the returned text must still replace the turn, not add a new message.
  it("a blocked resend from the composer goes back into edit mode", async () => {
    const h = harness({ inputValue: "edited", blockReason: () => "Add a key." });
    h.composer.editIndex = 1;
    await h.turn.submit("enter");
    expect(h.composer.resumeEdit).toHaveBeenCalledTimes(1);
  });

  it("an accepted resend from the composer stays out of edit mode", async () => {
    const h = harness({ inputValue: "edited" });
    h.composer.editIndex = 1;
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(h.composer.resumeEdit).not.toHaveBeenCalled();
  });

  it("rewinds, shows the shortened transcript and sends when nothing blocks", async () => {
    const kept = [userMessage("kept")];
    const h = harness({ messages: kept });
    await h.turn.editAndResend(1, "edited");
    expect(h.service.truncateMessages).toHaveBeenCalledWith(1);
    expect(h.renderTranscript).toHaveBeenCalledWith(kept);
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("keeps the edited text when showing the shortened transcript fails", async () => {
    const h = harness();
    h.renderTranscript.mockImplementationOnce(() => { throw new Error("render failed"); });
    await h.turn.editAndResend(1, "edited");
    expect(h.renderErrorMessage).toHaveBeenCalledWith("render failed");
    expect(h.input.value).toBe("edited");
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
  });
});

describe("ChatTurn: a bare @ is never sent", () => {
  it("CH-140-2: submitting only @ sends nothing", async () => {
    const h = harness({ inputValue: "@" });
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
  });

  it("a bare @ during a turn is not queued, and the draft stays", async () => {
    const h = harness({ inputValue: "@", streaming: true });
    await h.turn.submit("enter");
    expect(h.composer.queueComposerPrompt).not.toHaveBeenCalled();
    expect(h.input.value).toBe("@");
  });

  it("repeated bare @ tokens and a queued drain do not send", async () => {
    const repeated = harness({ inputValue: "@ @" });
    await repeated.turn.submit("enter");
    expect(repeated.service.sendPrompt).not.toHaveBeenCalled();
    const queued = harness({ inputValue: "@" });
    queued.state.queuedPromptArmed = true;
    await queued.turn.flushQueuedPromptIfReady();
    expect(queued.service.sendPrompt).not.toHaveBeenCalled();
  });
});

describe("ChatTurn: the retry snapshot and the preparing flag", () => {
  it("records the assembled prompt and the typed text when a send is accepted", async () => {
    const h = harness({ activeNote: "Notes/Plan.md" });
    await h.turn.sendPrompt("hello");
    const sent = String(h.service.sendPrompt.mock.calls[0][0]);
    // The prompt carries the context preamble; the display is only what the user typed.
    expect(sent).toContain('Active note "Notes/Plan.md"');
    expect(h.state.lastSentPrompt).toBe(sent);
    expect(h.state.lastSentDisplay).toBe("hello");
    expect(h.state.lastSentDisplay).not.toBe(h.state.lastSentPrompt);
  });

  it("does not record the snapshot for a blocked send", async () => {
    const h = harness({ accept: false });
    await h.turn.sendPrompt("hello");
    expect(h.state.lastSentPrompt).toBeNull();
    expect(h.state.lastSentDisplay).toBeNull();
  });

  it("a send blocked by a lost profile keeps the text and offers the profiles; another block does not (#673)", async () => {
    const lost = harness({ accept: false, inputValue: "my text", lostProfile: () => "This chat's model profile no longer exists." });
    await lost.turn.submit("enter");
    expect(lost.input.value).toBe("my text");
    expect(lost.pickProfile).toHaveBeenCalledOnce();
    const capped = harness({ accept: false, inputValue: "my text" });
    await capped.turn.submit("enter");
    expect(capped.pickProfile).not.toHaveBeenCalled();
  });

  it("a blocked send does not leave the next send refused", async () => {
    const h = harness({ accept: false, inputValue: "one" });
    await h.turn.submit("enter");
    h.input.value = "two";
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(2);
    expect(h.statusTexts.join(" ")).not.toContain("already starting");
  });

  it("a send whose preparation throws does not leave the next send refused", async () => {
    let calls = 0;
    const h = harness({
      inputValue: "one",
      initialize: async () => {
        calls += 1;
        if (calls === 1) throw new Error("storage full");
      },
    });
    // How the failure surfaces is A01-M14; this row only pins that the next send is not refused.
    await h.turn.submit("enter").catch(() => undefined);
    h.input.value = "two";
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(h.statusTexts.join(" ")).not.toContain("already starting");
  });

  it("Ask again falls back to the snapshot when the transcript has no user turn", async () => {
    const h = harness();
    h.state.lastSentPrompt = "snapshot text";
    h.state.lastSentDisplay = "typed";
    await h.turn.retryLast();
    expect(h.service.sendPrompt.mock.calls[0][0]).toBe("snapshot text");
  });

  it("A01-M10: Ask again re-runs the last accepted send, not a blocked one or the transcript's last turn", async () => {
    // The transcript's last user turn differs from the snapshot on purpose: Ask again is snapshot-first.
    const h = harness({ activeNote: "Notes/Plan.md", messages: [userMessage("older transcript turn")] });
    await h.turn.sendPrompt("Q");
    const accepted = String(h.service.sendPrompt.mock.calls[0][0]);
    h.setAccept(false);
    await h.turn.sendPrompt("blocked typed");
    h.service.sendPrompt.mockClear();
    h.setAccept(true);
    await h.turn.retryLast();
    expect(h.service.sendPrompt.mock.calls[0][0]).toBe(accepted);
    expect(h.renderOutgoingUserMessage).not.toHaveBeenCalledWith("blocked typed", expect.anything(), expect.anything());
  });

  it("Ask again uses the transcript's last user turn when nothing was sent in this view", async () => {
    const h = harness({ messages: [userMessage("from the transcript")] });
    await h.turn.retryLast();
    expect(String(h.service.sendPrompt.mock.calls[0][0])).toContain("from the transcript");
  });
});

describe("ChatTurn: text restored after a blocked send", () => {
  it("puts the blocked text in front of what the user typed meanwhile", async () => {
    const h = harness({
      accept: false,
      initialize: async () => {
        h.input.value = "typed later";
      },
    });
    await h.turn.sendPrompt("blocked first");
    expect(h.input.value.indexOf("blocked first")).toBeGreaterThanOrEqual(0);
    expect(h.input.value.indexOf("blocked first")).toBeLessThan(h.input.value.indexOf("typed later"));
  });

  it("parks the text in the draft of a tab that is no longer live", async () => {
    const h = harness({ accept: false, live: true });
    h.setLive(false);
    await h.turn.sendPrompt("parked text");
    expect(h.state.draft).toContain("parked text");
    expect(h.input.value).toBe("");
  });

  it("renders outgoing message and records both retry snapshots when steer falls back to send", async () => {
    const h = harness({ activeNote: "Notes/Plan.md" });
    h.service.steerPrompt.mockImplementationOnce(async (...args: unknown[]) => {
      (args[3] as ((n?: number, kind?: "send" | "steer") => void) | undefined)?.(0, "send");
    });
    await h.turn.steerActiveTurn("fallback text");
    expect(h.renderOutgoingUserMessage).toHaveBeenCalledTimes(1);
    expect(h.state.lastSentDisplay).toBe("fallback text");
    expect(h.state.lastSentPrompt).toContain("fallback text");
  });

  it("acquires and releases beginPreparingUserInput around async send preparation", async () => {
    let preparing = 0;
    const h = harness({
      initialize: async () => {
        expect(preparing).toBe(1);
      },
    });
    (h.service as Record<string, unknown>).beginPreparingUserInput = () => {
      preparing += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        preparing -= 1;
      };
    };
    await h.turn.sendPrompt("hello");
    expect(preparing).toBe(0);
  });

  it("forwards editSessionToken from composer through submit to truncateMessages", async () => {
    const h = harness({ inputValue: "rewritten" });
    h.composer.editIndex = 2;
    (h.composer as Record<string, unknown>).editSessionToken = 1;
    await h.turn.submit("enter");
    expect(h.service.truncateMessages).toHaveBeenCalledWith(2, 1);
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("aborts send without re-entering stale edit mode when Stop lands during rewindForResend", async () => {
    let releaseRewind!: (token: number) => void;
    const rewindGate = new Promise<number>((resolve) => { releaseRewind = resolve; });
    const h = harness({ inputValue: "edited" });
    h.composer.editIndex = 1;
    h.service.truncateMessages.mockImplementationOnce(() => rewindGate);
    const pending = h.turn.submit("enter");
    await tick();
    h.turn.stopActiveTurn();
    releaseRewind(1);
    await pending;
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(h.composer.resumeEdit).not.toHaveBeenCalled();
    expect(h.input.value).toBe("edited");
  });
});

describe("ChatTurn: the queued prompt while a send prepares", () => {
  it("stays armed and sends nothing while a send is still preparing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ inputValue: "first", initialize: () => gate, armed: true });
    const pending = h.turn.submit("enter");
    await Promise.resolve();
    await h.turn.flushQueuedPromptIfReady();
    expect(h.state.queuedPromptArmed).toBe(true);
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    release();
    await pending;
  });
});

describe("ChatTurn: a steer that prepares", () => {
  it("does not refuse a send once the turn has ended", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({
      inputValue: "steer text",
      streaming: true,
      initialize: async () => {
        calls += 1;
        if (calls === 1) await gate;
      },
    });
    const steering = h.turn.submit("enter");
    await Promise.resolve();
    h.setStreaming(false);
    h.input.value = "next message";
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(h.statusTexts.join(" ")).not.toContain("already starting");
    release();
    await steering;
  });
});

describe("ChatTurn: the preparing guard has one owner", () => {
  it("a steer accepted while a send prepares does not clear that send's guard", async () => {
    let calls = 0;
    let releaseSteer!: () => void;
    let releaseSend!: () => void;
    const steerGate = new Promise<void>((resolve) => { releaseSteer = resolve; });
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    const h = harness({
      inputValue: "steer text",
      streaming: true,
      initialize: async () => {
        calls += 1;
        if (calls === 2) await sendGate;
      },
    });
    // The steer is prepared and waits at the service until the new send is preparing.
    h.service.steerPrompt.mockImplementationOnce(async (...args: unknown[]) => {
      await steerGate;
      (args[3] as () => void)();
    });
    const steering = h.turn.submit("enter");
    await tick();
    h.setStreaming(false);
    h.input.value = "second";
    const second = h.turn.submit("enter");
    await tick();
    releaseSteer();
    await steering;
    h.input.value = "third";
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(h.statusTexts.join(" ")).toContain("already starting");
    releaseSend();
    await second;
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(String(h.service.sendPrompt.mock.calls[0][0])).toContain("second");
  });

  it("a finished send does not clear the guard of the send that started after it", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const h = harness({
      inputValue: "first",
      initialize: async () => {
        calls += 1;
        if (calls === 2) await secondGate;
      },
    });
    // The first turn is accepted and then runs until firstGate opens (its service call settles at turn end).
    h.service.sendPrompt.mockImplementationOnce(async (...args: unknown[]) => {
      (args[3] as () => void)();
      await firstGate;
    });
    const first = h.turn.submit("enter");
    await tick();
    await tick();
    h.input.value = "second";
    const second = h.turn.submit("enter");
    await tick();
    releaseFirst();
    await first;
    h.input.value = "third";
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(h.statusTexts.join(" ")).toContain("already starting");
    releaseSecond();
    await second;
  });
});

describe("ChatTurn: a refused submit keeps the edit (A01-M26), also while a send prepares", () => {
  it("keeps the edit state when a send is still preparing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ inputValue: "first", initialize: () => gate });
    const first = h.turn.submit("enter");
    await tick();
    const endedBefore = h.composer.endEditing.mock.calls.length;
    h.composer.editIndex = 1;
    h.input.value = "edited";
    await h.turn.submit("enter");
    expect(h.composer.endEditing.mock.calls.length).toBe(endedBefore);
    expect(h.composer.editIndex).toBe(1);
    expect(h.statusTexts.join(" ")).toContain("already starting");
    release();
    await first;
  });
});

describe("ChatTurn: Ask again and edit-resend respect the preparing guard", () => {
  it("Ask again does not run ahead of a send that is still preparing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ inputValue: "new message", messages: [userMessage("Q")], initialize: () => gate });
    h.state.lastSentPrompt = "old prompt";
    const sending = h.turn.submit("enter");
    await tick();
    await h.turn.retryLast();
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(h.statusTexts.join(" ")).toContain("Wait for the current turn to finish");
    release();
    await sending;
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(String(h.service.sendPrompt.mock.calls[0][0])).toContain("new message");
  });

  it("a second submit during an edit-resend's rewind is refused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness();
    h.service.truncateMessages.mockImplementationOnce(async () => { await gate; return 1; });
    const editing = h.turn.editAndResend(1, "edited");
    await tick();
    h.input.value = "second";
    await h.turn.submit("enter");
    expect(h.statusTexts.join(" ")).toContain("already starting");
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    release();
    await editing;
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(String(h.service.sendPrompt.mock.calls[0][0])).toContain("edited");
  });

  it("the edit-resend releases the guard when the rewind fails", async () => {
    const h = harness();
    h.service.truncateMessages.mockRejectedValueOnce(new Error("session changed"));
    await h.turn.editAndResend(1, "edited");
    h.input.value = "next";
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
    expect(h.statusTexts.join(" ")).not.toContain("already starting");
  });

  it("a send whose render fails restores its text and leaves no snapshot", async () => {
    const h = harness();
    h.renderOutgoingUserMessage.mockImplementationOnce(() => { throw new Error("render failed"); });
    await h.turn.sendPrompt("hello").catch(() => undefined);
    expect(h.state.lastSentPrompt).toBeNull();
    expect(h.state.lastSentDisplay).toBeNull();
    expect(h.input.value).toContain("hello");
  });
});

describe("ChatTurn: a Stop during preparation", () => {
  it("cancels a send that was still preparing and keeps its text", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ inputValue: "send me", initialize: () => gate });
    const pending = h.turn.submit("enter");
    await Promise.resolve();
    h.turn.stopActiveTurn();
    release();
    await pending;
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(h.input.value).toBe("send me");
  });

  it("does not cancel a later send", async () => {
    const h = harness({ inputValue: "later" });
    h.turn.stopActiveTurn();
    await h.turn.submit("enter");
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not flush a queued prompt while a turn is still preparing", async () => {
    const h = harness({ inputValue: "queued text", armed: true, inFlight: true });
    await h.turn.flushQueuedPromptIfReady();
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(h.state.queuedPromptArmed).toBe(true);
    h.setInFlight(false);
    await h.turn.flushQueuedPromptIfReady();
    expect(h.service.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("queues the toolbar button while a turn is still preparing", async () => {
    const h = harness({ inputValue: "queued text", inFlight: true });
    await h.turn.submit("button");
    expect(h.composer.queueComposerPrompt).toHaveBeenCalledTimes(1);
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
  });
});


describe("P2: retry feedback and live edit index", () => {
  it("a second Ask again during the failed-turn rewind is refused with a notice", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const failed = { role: "assistant", content: [], stopReason: "error", timestamp: 2 } as unknown as AgentMessage;
    const h = harness({ messages: [userMessage("Q"), failed] });
    h.state.lastSentPrompt = "Q";
    h.service.truncateMessages.mockImplementationOnce(async () => { await gate; return 1; });
    const first = h.turn.retryLast();
    await tick();
    await h.turn.retryLast();
    expect(h.service.truncateMessages).toHaveBeenCalledTimes(1);
    expect(h.statusTexts.join(" ")).toContain("Wait for the current turn to finish");
    release();
    await first;
    expect(h.service.continueTurn).toHaveBeenCalledTimes(1);
  });

  it("A02-M19: a second Ask again while a turn is in flight shows no error and does not send", async () => {
    const h = harness({ messages: [userMessage("Q")], inFlight: true });
    h.state.lastSentPrompt = "Q";
    await h.turn.retryLast();
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(h.renderErrorMessage).not.toHaveBeenCalled();
    expect(h.statusTexts.join(" ")).toContain("Wait for the current turn to finish");
  });

  it("A01-M34: Ask again while streaming says to wait instead of silently doing nothing", async () => {
    const h = harness({ messages: [userMessage("Q")], streaming: true });
    h.state.lastSentPrompt = "Q";
    await h.turn.retryLast();
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(h.statusTexts.join(" ")).toContain("Wait for the current turn to finish");
  });

  it("A01-M24: a live accepted send renders its user bubble with the transcript index for editing", async () => {
    const h = harness({ messages: [userMessage("older")] });
    await h.turn.sendPrompt("hello");
    expect(h.renderOutgoingUserMessage).toHaveBeenCalledWith("hello", expect.anything(), expect.anything(), 1);
  });

  it("A01-M24: a retried live bubble also carries the transcript edit index", async () => {
    const h = harness({ messages: [userMessage("Q")] });
    await h.turn.retryLast();
    expect(h.renderOutgoingUserMessage).toHaveBeenCalledWith("Q", [], [], 1);
  });

  it("A01-M24: waiting reports prepended ahead of a send offset the live edit index", async () => {
    const h = harness({ messages: [userMessage("older")], waitingReports: 2 });
    await h.turn.sendPrompt("hello");
    expect(h.renderOutgoingUserMessage).toHaveBeenCalledWith("hello", expect.anything(), expect.anything(), 3);
  });

  it("A01-M24: waiting reports prepended ahead of a retry offset the retry edit index", async () => {
    const h = harness({ messages: [userMessage("Q")], waitingReports: 1 });
    await h.turn.retryLast();
    expect(h.renderOutgoingUserMessage).toHaveBeenCalledWith("Q", [], [], 2);
  });
});


describe("ChatTurn: edit-and-resend tab binding (A01-M6c)", () => {
  it("does not send the edit into a tab that became active during the rewind", async () => {
    const h = harness({ messages: [userMessage("kept")] });
    const otherState = freshChatTabState();
    const otherService = { sendPrompt: vi.fn(async () => {}) };
    const otherTab = { service: otherService, unsubscribe: () => {}, state: otherState } as unknown as ChatTab;
    const original = h.service.truncateMessages.getMockImplementation();
    h.service.truncateMessages.mockImplementationOnce(async () => {
      h.switchTab(otherTab);
      return original ? original() : 1;
    });
    await h.turn.editAndResend(1, "edited");
    expect(otherService.sendPrompt).not.toHaveBeenCalled();
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
    expect(otherState.draft).toBe("");
    expect(h.service.reportSessionChanged).toHaveBeenCalledTimes(1);
    // The text stays parked in the rewound tab's own draft, not dropped.
    expect(h.state.draft).toBe("edited");
    expect(h.service.truncateMessages).toHaveBeenCalledWith(1);
  });
});

describe("ChatTurn: a chat that lost its profile (#806 review)", () => {
  const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: "boom", timestamp: 2 } as unknown as AgentMessage;

  it("Ask again on a blocked chat keeps the failed turn and says why", async () => {
    const h = harness({ messages: [userMessage("Q"), failed], blockReason: () => "Pick a profile." });
    await h.turn.retryLast();
    expect(h.service.truncateMessages).not.toHaveBeenCalled();
    expect(h.service.continueTurn).not.toHaveBeenCalled();
    expect(h.renderErrorMessage).toHaveBeenCalledWith("Pick a profile.");
  });

  it("a send cancelled by Stop does not open the profile picker", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ accept: false, lostProfile: () => "deleted", initialize: () => gate });
    const sending = h.turn.sendPrompt("hello");
    h.turn.stopActiveTurn();
    release();
    await sending;
    expect(h.input.value).toBe("hello");
    expect(h.pickProfile).not.toHaveBeenCalled();
  });

  it("refuses editAndResend before truncating when editSessionToken no longer matches", async () => {
    const h = harness({ messages: [userMessage("old")] });
    await h.turn.editAndResend(0, "rewritten", undefined, undefined, undefined, 999);
    expect(h.service.truncateMessages).not.toHaveBeenCalled();
    expect(h.service.reportSessionChanged).toHaveBeenCalledTimes(1);
    expect(h.service.sendPrompt).not.toHaveBeenCalled();
  });

  it("keeps lastSentPrompt unchanged when steering mid-turn", async () => {
    const h = harness();
    await h.turn.sendPrompt("original prompt");
    expect(h.state.lastSentDisplay).toBe("original prompt");
    (h.service as unknown as { steerPrompt: ReturnType<typeof vi.fn> }).steerPrompt = vi.fn(async (_p, _i, _t, onAccepted) => { onAccepted?.(); });
    await h.turn.steerActiveTurn("mid-turn steer");
    expect(h.state.lastSentDisplay).toBe("original prompt");
  });

  it("uses persisted branchMessageCount for outgoing editIndex when synthesized extras exist", async () => {
    const h = harness({ messages: [userMessage("one"), { role: "toolResult", toolCallId: "c1", content: [], timestamp: 2 } as unknown as AgentMessage] });
    (h.service as unknown as { getChatTranscript: () => unknown }).getChatTranscript = () => ({
      items: [],
      messages: h.service.getMessages(),
      branchMessageCount: 1,
    });
    await h.turn.sendPrompt("two");
    expect(h.renderOutgoingUserMessage).toHaveBeenCalledWith("two", [], [], 1);
  });
});
