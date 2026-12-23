import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { renderChatTranscript, type ChatTranscriptView } from "../../src/ui/chat-transcript-refresh";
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
    // The redraw production uses, for example when a compaction record lands.
    renderChatTranscript(ui.view as unknown as ChatTranscriptView);
    expect(ui.$(".agentic-chat-user.is-editing")?.textContent).toContain("first");

    ui.$<HTMLButtonElement>('[data-ac="edit-cancel"]')?.click();
    await settle();
    expect(ui.$(".is-editing")).toBeNull();
  });
});
