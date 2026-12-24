import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  document.body.replaceChildren();
});

describe("rewind to here (#784)", () => {
  it("says before the send how many later messages go, and Cancel keeps them", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("one"), replayTextTurn("two"), replayTextTurn("three")] });
    for (const prompt of ["first", "second", "third"]) {
      await ui.send(prompt);
      await ui.idle();
    }
    ui.$<HTMLElement>('[data-ac="user-message"]')?.click();
    await settle();
    expect(ui.$('[data-ac="status"]')?.textContent).toBe(
      "Rewind to here: sending removes this reply and 2 later messages. Files stay changed. /commands are sent as text.",
    );

    ui.$<HTMLButtonElement>('[data-ac="edit-cancel"]')?.click();
    await settle();
    expect(ui.$('[data-ac="status"]')?.textContent).toBe("");
    expect(ui.$('[data-ac="messages"]')?.textContent).toContain("three");
  });

  it("keeps saying what the send removes when a settings save or a mode change redraws the bar", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("one"), replayTextTurn("two")] });
    for (const prompt of ["first", "second"]) {
      await ui.send(prompt);
      await ui.idle();
    }
    ui.$<HTMLElement>('[data-ac="user-message"]')?.click();
    await settle();
    await ui.plugin.settingsStore.save();
    await settle();
    expect(ui.$('[data-ac="status"]')?.textContent).toContain("sending removes this reply and 1 later message.");

    ui.$<HTMLButtonElement>('[data-ac="edit-cancel"]')?.click();
    await settle();
    expect(ui.$('[data-ac="status"]')?.textContent).toBe("");
  });
});
