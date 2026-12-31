import { afterEach, describe, expect, it } from "vitest";
import { replayMixedTurn, replayTextTurn, replayToolCallTurn, type ReplayTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView, type MountOptions } from "./support/mount-chat-view";
import { shownNotices } from "./support/obsidian-dom";
import { healDanglingToolCalls } from "../../src/session/dangling-tool-calls";

/** Behavior of the last polish before v1.0.0 (chaos findings). */

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
  ui = undefined as unknown as MountedChatView;
  document.body.empty();
});

async function mount(turns: ReplayTurn[], options: Omit<MountOptions, "turns"> = {}): Promise<void> {
  ui = await mountChatView({ turns, ...options });
}

/** Holds every `hold: true` turn until the test releases it, one at a time. */
function holds(): { wait: () => Promise<void>; release: () => Promise<void> } {
  const waiting: Array<() => void> = [];
  return {
    wait: () => new Promise<void>((resolve) => waiting.push(resolve)),
    release: async () => {
      waiting.shift()?.();
      await settle();
    },
  };
}

const failedText = () => ui.$$(".agentic-chat-activity-fail").map((el) => el.textContent).join("");

describe("denied and stopped calls", () => {
  const write = replayToolCallTurn("call-1", "write", { path: "Notes/new.md", content: "hello" });

  async function waitingCard(): Promise<HTMLElement> {
    await ui.send("create a note");
    await settle();
    return ui.$('[data-ac="approval"]') as HTMLElement;
  }

  it("does not count a denied call as failed", async () => {
    await mount([write, replayTextTurn("ok")], { approve: undefined });
    const card = await waitingCard();
    const deny = card.querySelector<HTMLButtonElement>('[data-ac="approval-deny"]') as HTMLButtonElement;
    deny.click();
    const reason = card.querySelector<HTMLTextAreaElement>("textarea") as HTMLTextAreaElement;
    reason.value = "not this one";
    deny.click();
    await ui.idle();
    expect(ui.$('[data-ac="step-approval"]')?.textContent).toBe("Denied by you");
    expect(failedText()).toBe("");
  });

  it("does not count a stopped call as failed", async () => {
    await mount([write], { approve: undefined });
    await waitingCard();
    ui.$<HTMLButtonElement>('[data-ac="stop"]')?.click();
    await ui.idle();
    expect(failedText()).toBe("");
  });

  it("does not count a call a per-tool Deny blocked as failed, and says why", async () => {
    // Deny set while a turn runs: the tool was in that turn's list, so the gate
    // blocks the call. Later turns do not list it at all (#541).
    const held = holds();
    await mount([{ ...write, hold: true }, replayTextTurn("ok")], {
      settings: { approval: { perTool: {} } as never },
      waitForRelease: held.wait,
    });
    const sent = ui.send("create a note");
    await settle();
    ui.settings.approval.perTool = { write: "deny" };
    await held.release();
    await sent;
    await ui.idle();
    expect(ui.$('[data-ac="step-approval"]')?.textContent).toBe("Blocked by your settings");
    expect(failedText()).toBe("");
  });

  it("leaves no error in the chat for a mode switch refused while the turn ran", async () => {
    await mount([write], { approve: undefined });
    await waitingCard();
    await (ui.view as unknown as { setMode: (mode: string) => Promise<boolean> }).setMode("yolo");
    ui.$<HTMLButtonElement>('[data-ac="stop"]')?.click();
    await ui.idle();
    expect(ui.$$(".agentic-chat-info-error")).toHaveLength(0);
    expect(shownNotices).toContain("Can't switch mode while the agent is responding.");
  });

  it("does not paint a denied or stopped row as an error", async () => {
    await mount([write], { approve: undefined });
    await waitingCard();
    ui.$<HTMLButtonElement>('[data-ac="stop"]')?.click();
    await ui.idle();
    const row = ui.$('[data-ac="step"]');
    expect(row?.classList.contains("is-declined")).toBe(true);
    expect(row?.classList.contains("is-error")).toBe(false);
    expect(row?.querySelector(".agentic-chat-status-icon")?.classList.contains("is-partial")).toBe(true);
  });

  const headline = () => ui.$('[data-ac="activity"]');
  const notRunText = () => ui.$$(".agentic-chat-activity-not-run").map((el) => el.textContent).join("");

  it("does not show a plain green headline when a write was stopped, and no Error label", async () => {
    await mount([write], { approve: undefined });
    await waitingCard();
    ui.$<HTMLButtonElement>('[data-ac="stop"]')?.click();
    await ui.idle();
    expect(notRunText()).toBe("1 not run");
    expect(headline()?.getAttribute("data-ac-state")).toBe("partial");
    expect(ui.$(".agentic-chat-step-result")).toBeNull();
  });

  it("counts a denied write as not run and shows the reason without an Error label", async () => {
    await mount([write, replayTextTurn("ok")], { approve: async () => ({ approved: false, remember: false, reason: "not this one" }) });
    await ui.send("create a note");
    await ui.idle();
    expect(notRunText()).toBe("1 not run");
    expect(headline()?.getAttribute("data-ac-state")).toBe("partial");
    expect(ui.$(".agentic-chat-step-section-label.is-result")?.textContent).toBe("Result");
  });

  it("keeps the Thinking line after a switch to another tab and back while it waits", async () => {
    const held = holds();
    await mount([{ ...replayTextTurn("ok"), hold: true }], { waitForRelease: held.wait });
    const sent = ui.send("hi");
    await settle();
    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    ui.$$<HTMLElement>('[data-ac="tab"]')[0]?.click();
    await settle();
    expect(ui.$('[data-ac="activity"]:not(.is-hidden) [data-ac="thought"]')).not.toBeNull();
    await held.release();
    await sent;
    await ui.idle();
    expect(ui.$$('[data-ac="thought"].is-empty:not(.is-done)')).toHaveLength(0);
  });

  it("keeps the waiting line and the answer after a tab switch that lands between two steps", async () => {
    const held = holds();
    const read = replayToolCallTurn("call-r", "read", { path: "Notes/missing.md" });
    await mount([read, { ...replayTextTurn("The second answer."), hold: true }], { waitForRelease: held.wait });
    const sent = ui.send("read it");
    await settle();
    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    ui.$$<HTMLElement>('[data-ac="tab"]')[0]?.click();
    await settle();
    expect(ui.$('[data-ac="thought"]')).not.toBeNull();
    await held.release();
    await sent;
    await ui.idle();
    expect(ui.root.textContent).toContain("The second answer.");
  });

  async function switchAwayAndBack(): Promise<void> {
    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    ui.$$<HTMLElement>('[data-ac="tab"]')[0]?.click();
    await settle();
  }

  it("keeps the result of a call that was running across a tab switch", async () => {
    const mixed = replayMixedTurn([{ id: "call-2", name: "write", args: { path: "Notes/new.md", content: "hello" } }, { text: "Writing it now." }]);
    await mount([mixed, replayTextTurn("Done.")], { approve: undefined });
    await waitingCard();
    await switchAwayAndBack();
    ui.$<HTMLButtonElement>('[data-ac="approval-allow"]')?.click();
    await ui.idle();
    expect(ui.app.vault.contentOf("Notes/new.md")).toBe("hello");
    expect(notRunText()).toBe("");
  });

  it("gives the next message its own bubble after a redraw that landed inside a message", async () => {
    await mount([]);
    const transcript = (ui.view as unknown as {
      transcript: {
        beginAssistantMessage: () => void;
        renderTranscript: (messages: unknown[]) => void;
        finalizeBubble: (message: unknown) => void;
        host: { isStreaming: () => boolean };
      };
    }).transcript;
    const say = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
    transcript.host.isStreaming = () => true;
    transcript.beginAssistantMessage();
    transcript.renderTranscript([{ role: "user", content: [{ type: "text", text: "go" }] }]);
    transcript.finalizeBubble(say("First answer."));
    transcript.beginAssistantMessage();
    transcript.finalizeBubble(say("Second answer."));
    await settle();
    expect(ui.root.textContent).toContain("First answer.");
    expect(ui.root.textContent).toContain("Second answer.");
  });

  it("shows an opened chat's cut-off call as a redraw does: not run, with no result", async () => {
    await mount([]);
    const transcript = (ui.view as unknown as { transcript: { renderTranscript: (messages: unknown[]) => void } }).transcript;
    transcript.renderTranscript(
      healDanglingToolCalls([
        { role: "user", content: [{ type: "text", text: "create a note" }] },
        { role: "assistant", content: [{ type: "toolCall", id: "c-1", name: "write", arguments: { path: "a.md", content: "x" } }] },
      ] as never),
    );
    expect(notRunText()).toBe("1 not run");
    expect(ui.root.textContent).not.toContain("did not finish");
  });

  it("shows a call a reload cut off as not run", async () => {
    await mount([]);
    const transcript = (ui.view as unknown as { transcript: { renderTranscript: (messages: unknown[]) => void } }).transcript;
    transcript.renderTranscript([
      { role: "user", content: [{ type: "text", text: "create a note" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "c-1", name: "write", arguments: { path: "a.md", content: "x" } }] },
    ]);
    expect(notRunText()).toBe("1 not run");
    expect(headline()?.getAttribute("data-ac-state")).toBe("partial");
  });

  it("shows an approval interrupted by a reload as Interrupted (reload), not Stopped by you", async () => {
    await mount([write], { approve: undefined });
    await waitingCard();
    const view = ui.view as unknown as {
      service: { getSessionInfo: () => { path?: string } };
    };
    const path = view.service.getSessionInfo()?.path;
    const adapter = ui.adapter;
    await ui.close();
    ui = undefined as unknown as MountedChatView;
    const again = await mountChatView({ adapter, state: { openTabs: [path], activeTab: 0 }, turns: [] });
    try {
      expect(again.$('[data-ac="step-approval"]')?.textContent).toBe("Interrupted (reload)");
    } finally {
      await again.close();
    }
  });

  it("still counts a call that failed", async () => {
    await mount([replayToolCallTurn("call-1", "read", { path: "Notes/missing.md" }), replayTextTurn("ok")]);
    await ui.send("read it");
    await ui.idle();
    expect(failedText()).toBe("1 failed");
  });
});
