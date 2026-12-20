import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, seedFile, settle, type MountedChatView } from "./support/mount-chat-view";
import { renderContextChips } from "../../src/ui/context-chip-renderer";

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  document.body.replaceChildren();
});

interface Internals {
  beginEdit: (index: number, text: string, el: HTMLElement) => void;
  chatTabs: { addTab: () => Promise<void>; tabs: Array<{ state: { attachments: unknown[] } }> };
}

describe("RW-12: an edit left behind by a tab switch", () => {
  it("does not leave that turn's chips staged in the tab", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("answer")] });
    await seedFile(ui.app, "Notes/A.md", "alpha");
    const view = ui.view as unknown as Internals;
    view.chatTabs.tabs[0].state.attachments.push("Notes/A.md");
    await ui.send("question");
    await ui.idle();
    expect(view.chatTabs.tabs[0].state.attachments).toEqual([]);

    view.beginEdit(0, "question", document.createElement("div"));
    await settle();
    expect(view.chatTabs.tabs[0].state.attachments).toEqual(["Notes/A.md"]);
    await view.chatTabs.addTab();
    await settle();
    expect(view.chatTabs.tabs[0].state.attachments).toEqual([]);
  });
});

describe("A01-M17: many attachments", () => {
  const render = (count: number): string | undefined => {
    const parent = document.body.createDiv();
    renderContextChips(parent, { attachments: Array.from({ length: count }, (_, i) => `Notes/${i}.md`), privateNotePath: null }, { removeAttachment: () => undefined });
    return parent.querySelector(".agentic-chat-chips-warning")?.textContent ?? undefined;
  };

  it("warns before the send above 10, not at 10", () => {
    expect(render(10)).toBeUndefined();
    expect(render(11)).toContain("11 attachments");
  });
});
