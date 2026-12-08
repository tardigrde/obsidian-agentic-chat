import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn, type ReplayTurn } from "../../src/agent/replay-stream";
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

const userBubbles = () => ui.$$('[data-ac="user-message"]').map((el) => el.textContent ?? "");

describe("queued messages", () => {
  it("sends a message that was queued while an earlier queued message ran", async () => {
    const held = holds();
    await mount(
      [replayTextTurn("one", { hold: true }), replayTextTurn("two", { hold: true }), replayTextTurn("three")],
      { waitForRelease: held.wait },
    );
    await ui.send("first");
    await ui.queue("second");
    await held.release();
    await ui.queue("third");
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(3);
    expect(userBubbles()).toEqual(["first", "second", "third"]);
    expect(ui.$(".agentic-chat-chip.is-pending")).toBeNull();
  });
});
