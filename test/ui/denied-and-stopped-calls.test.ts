import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn, replayToolCallTurn, type ReplayTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView, type MountOptions } from "./support/mount-chat-view";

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
      settings: { approval: { mutating: "ask", perTool: {} } as never },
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

  it("still counts a call that failed", async () => {
    await mount([replayToolCallTurn("call-1", "read", { path: "Notes/missing.md" }), replayTextTurn("ok")]);
    await ui.send("read it");
    await ui.idle();
    expect(failedText()).toBe("· 1 failed");
  });
});
