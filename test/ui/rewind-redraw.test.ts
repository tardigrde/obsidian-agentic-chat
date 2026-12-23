import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  document.body.replaceChildren();
});

describe("a redraw while a sent message is edited (#784)", () => {
  it("keeps the edit mark, and Cancel still removes it", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("one"), replayTextTurn("two")] });
    for (const prompt of ["first", "second"]) {
      await ui.send(prompt);
      await ui.idle();
    }
    ui.$<HTMLElement>('[data-ac="user-message"]')?.click();
    await settle();
    const view = ui.view as unknown as { service: { getMessages(): unknown[] }; renderTranscript(messages: unknown[]): void };
    view.renderTranscript(view.service.getMessages());
    expect(ui.$(".agentic-chat-user.is-editing")?.textContent).toContain("first");

    ui.$<HTMLButtonElement>('[data-ac="edit-cancel"]')?.click();
    await settle();
    expect(ui.$(".is-editing")).toBeNull();
  });
});
