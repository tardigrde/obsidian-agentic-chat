import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
  ui = undefined as unknown as MountedChatView;
  document.body.empty();
});

const userBubbles = () => ui.$$('[data-ac="user-message"]').map((el) => el.textContent ?? "");

describe("A01-M13 through the real ChatView", () => {
  it("a /skill that sends no prompt does not swallow the next user message", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("ok")] });
    await ui.send("/skill nope");
    await ui.idle();
    expect(ui.calls()).toBe(0);
    ui.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "STEERED-AFTER" }], timestamp: 1 } });
    await settle();
    expect(userBubbles().some((text) => text.includes("STEERED-AFTER"))).toBe(true);
  });

  it("a /agent that sends no prompt does not swallow the next user message", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("ok")] });
    await ui.send("/agent nope do it");
    await ui.idle();
    ui.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "STEERED-AFTER" }], timestamp: 1 } });
    await settle();
    expect(userBubbles().some((text) => text.includes("STEERED-AFTER"))).toBe(true);
  });

  it("a # instruction that sends no prompt does not swallow the next user message", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("ok")], settings: { openrouterApiKey: "" } });
    await ui.send("# remember this");
    await ui.idle();
    expect(ui.calls()).toBe(0);
    ui.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "STEERED-AFTER" }], timestamp: 1 } });
    await settle();
    expect(userBubbles().some((text) => text.includes("STEERED-AFTER"))).toBe(true);
  });
});
