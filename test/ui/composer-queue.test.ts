import { afterEach, describe, expect, it } from "vitest";
import { replayErrorTurn, replayTextTurn, type ReplayTurn } from "../../src/agent/replay-stream";
import { mountChatView, seedFile, settle, type MountedChatView, type MountOptions } from "./support/mount-chat-view";

/** Queued messages: dashed bubbles in the chat, sent in order, one turn each. */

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

const heldTurn = (text: string) => replayTextTurn(text, { hold: true });
const userBubbles = () => ui.$$('[data-ac="user-message"] .agentic-chat-user-text').map((el) => el.textContent ?? "");
const queued = () => ui.$$('[data-ac="queued-message"] .agentic-chat-user-text').map((el) => el.textContent ?? "");
const labels = () => ui.$$(".agentic-chat-queued-label").map((el) => el.textContent ?? "");
const composer = () => ui.$<HTMLTextAreaElement>('[data-ac="composer-input"]')!;
const press = async (hook: string, index = 0) => {
  ui.$$('[data-ac="' + hook + '"]')[index].click();
  await settle();
};
const key = async (name: string) => {
  composer().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  await settle();
};
const attachedLabels = () => ui.$$('[data-ac="chips"] .agentic-chat-chip-label').map((el) => el.textContent ?? "");

describe("queued messages", () => {
  it("shows one bubble for each queued message and sends them in order, one turn each", async () => {
    const held = holds();
    await mount([heldTurn("one"), heldTurn("two"), heldTurn("three"), replayTextTurn("four")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    await ui.queue("third");
    await ui.queue("fourth");
    expect(queued()).toEqual(["second", "third", "fourth"]);
    expect(labels()).toEqual(["Queued. Sends after this turn.", "Queued. Number 2 in line.", "Queued. Number 3 in line."]);
    // The composer is empty again, so the round button is Stop.
    expect(composer().value).toBe("");
    expect(ui.$('[data-ac="send"]')?.getAttribute("data-ac-state")).toBe("stop");

    await held.release();
    expect(ui.calls()).toBe(2);
    expect(userBubbles()).toEqual(["first", "second"]);
    expect(queued()).toEqual(["third", "fourth"]);
    await held.release();
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(4);
    expect(userBubbles()).toEqual(["first", "second", "third", "fourth"]);
    expect(queued()).toEqual([]);
  });

  it("sends a message that was queued while an earlier queued message ran", async () => {
    const held = holds();
    await mount([heldTurn("one"), heldTurn("two"), replayTextTurn("three")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    await held.release();
    await ui.queue("third");
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(3);
    expect(userBubbles()).toEqual(["first", "second", "third"]);
  });

  it("leaves a draft in the composer when a queued message is sent", async () => {
    const held = holds();
    await mount([heldTurn("one"), replayTextTurn("two")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    composer().value = "still typing";
    await held.release();
    await ui.idle();
    expect(userBubbles()).toEqual(["first", "second"]);
    expect(composer().value).toBe("still typing");
  });

  it("the pencil puts the message back above the draft; queued again, it goes last", async () => {
    const held = holds();
    await mount([heldTurn("one")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    await ui.queue("third");
    composer().value = "typed";
    await press("queued-edit");
    expect(composer().value).toBe("second\n\ntyped");
    expect(queued()).toEqual(["third"]);
    await ui.queue(composer().value);
    expect(queued()).toEqual(["third", "second\n\ntyped"]);
    await key("Escape");
    await held.release();
  });

  it("the X deletes the message, and ArrowUp brings its text back", async () => {
    const held = holds();
    await mount([heldTurn("one")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    await press("queued-delete");
    expect(queued()).toEqual([]);
    expect(composer().value).toBe("");
    await key("ArrowUp");
    expect(composer().value).toBe("second");
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(1);
  });

  it("Stop gives every queued text back in order and sends none", async () => {
    const held = holds();
    await mount([heldTurn("one")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    await ui.queue("third");
    await press("stop");
    await held.release();
    await ui.idle();
    expect(composer().value).toBe("second\n\nthird");
    expect(queued()).toEqual([]);
    expect(ui.calls()).toBe(1);
  });

  it("a failed turn gives every queued text back, and says so", async () => {
    const held = holds();
    await mount([replayErrorTurn("400 bad request", { hold: true })], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    await ui.queue("third");
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(1);
    expect(queued()).toEqual([]);
    expect(composer().value).toBe("second\n\nthird");
    expect(ui.$('[data-ac="status"]')?.textContent).toContain("Your queued text is back in the composer.");
  });

  it("the spend cap gives every queued text back", async () => {
    const held = holds();
    await mount([replayTextTurn("one", { hold: true, usage: { cost: { total: 1 } } })], {
      waitForRelease: held.wait,
      settings: { notifications: { enabled: true, costAlertUsd: 0, costCapUsd: 0.5, totalCapUsd: 0 } },
    });
    await ui.send("first");
    await ui.queue("second");
    await ui.queue("third");
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(1);
    expect(queued()).toEqual([]);
    expect(composer().value).toBe("second\n\nthird");
  });

  it("an attached note moves into the queued bubble, and the pencil brings the chip back", async () => {
    const held = holds();
    await mount([heldTurn("one")], { waitForRelease: held.wait });
    const note = await seedFile(ui.app, "Notes/A.md");
    await ui.send("first");
    ui.view.attachVaultEntryFromMenu(note);
    await ui.queue("read this");
    expect(attachedLabels()).toEqual([]);
    expect(ui.$('[data-ac="queued-message"]')?.textContent).toContain("Attached: Notes/A.md");
    await press("queued-edit");
    expect(attachedLabels()).toEqual(["Notes/A.md"]);
    await key("Escape");
    await held.release();
  });

  it("a queued message names the note that was open when it was written, not the one open when it is sent", async () => {
    const held = holds();
    await mount([heldTurn("one"), replayTextTurn("two")], { waitForRelease: held.wait });
    const open = async (path: string) => {
      const note = await seedFile(ui.app, path);
      ui.app.workspace.activeFile = note;
      ui.app.workspace.trigger("file-open", note);
      await settle();
    };
    await ui.send("first");
    await open("Notes/A.md");
    await ui.queue("shorten this note");
    await open("Notes/B.md");
    await held.release();
    await ui.idle();
    const messages = (ui.view as unknown as { service: { getMessages(): Array<{ role: string; content: unknown }> } }).service.getMessages();
    const sent = JSON.stringify(messages.filter((message) => message.role === "user").at(-1)?.content);
    expect(sent).toContain("shorten this note");
    expect(sent).toContain("Notes/A.md");
    expect(sent).not.toContain("Notes/B.md");
  });

  it("a command queued before a message runs first, and the message is a turn after it", async () => {
    const held = holds();
    await mount([heldTurn("one"), replayTextTurn("two")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("/help");
    await ui.queue("second");
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(2);
    expect(userBubbles()).toEqual(["first", "second"]);
    expect(ui.root.textContent).toContain("start a new conversation");
  });

  it("the bubbles stay through a tab switch, and belong to their own tab", async () => {
    const held = holds();
    await mount([heldTurn("one")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    await press("tab-add");
    expect(queued()).toEqual([]);
    const tabs = ui.view as unknown as { switchToTab: (index: number) => Promise<void> };
    await tabs.switchToTab(0);
    await settle();
    expect(queued()).toEqual(["second"]);
    await key("Escape");
    await held.release();
  });

  it("a new conversation gives the queued texts back and sends none", async () => {
    const held = holds();
    await mount([heldTurn("one")], { waitForRelease: held.wait });
    await ui.send("first");
    await ui.queue("second");
    void ui.view.startNewConversation();
    await settle();
    await held.release();
    await ui.idle();
    expect(queued()).toEqual([]);
    expect(composer().value).toBe("second");
    expect(ui.calls()).toBe(1);
  });

  it("after a reload the queued texts are in the composer, not sent", async () => {
    const held = holds();
    await mount([replayTextTurn("zero"), heldTurn("one")], { waitForRelease: held.wait });
    await ui.send("before");
    await ui.idle();
    await ui.send("first");
    await ui.queue("second");
    await ui.queue("third");
    const { adapter } = ui;
    const state: unknown = JSON.parse(JSON.stringify(ui.view.getState()));
    await ui.close();
    document.body.empty();
    await mount([], { adapter, state });
    expect(userBubbles()).toContain("before");
    expect(queued()).toEqual([]);
    expect(composer().value).toBe("second\n\nthird");
    expect(ui.calls()).toBe(0);
  });
});
