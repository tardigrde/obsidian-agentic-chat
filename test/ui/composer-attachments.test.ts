import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn, type ReplayTurn } from "../../src/agent/replay-stream";
import { mountChatView, seedFile, settle, type MountedChatView, type MountOptions } from "./support/mount-chat-view";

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
const composer = () => ui.$<HTMLTextAreaElement>('[data-ac="composer-input"]') as HTMLTextAreaElement;
const attachmentChips = () => ui.$$(".agentic-chat-chip:not(.is-pending):not(.is-private) .agentic-chat-chip-label").map((el) => el.textContent);

async function attachNote(path = "Notes/Seed.md"): Promise<void> {
  await seedFile(ui.app, path, "seed body");
  ui.view.attachVaultEntryFromMenu(ui.app.vault.getFileByPath(path) as never);
  await settle();
}

describe("attachments after a send", () => {
  it("clears the chips; the sent message keeps its label and later messages do not get it", async () => {
    await mount([replayTextTurn("one"), replayTextTurn("two")]);
    await attachNote();
    await ui.send("first");
    await ui.idle();
    expect(attachmentChips()).toEqual([]);
    await ui.send("second");
    await ui.idle();
    expect(userBubbles()[0]).toContain("Attached:");
    expect(userBubbles()[1]).not.toContain("Attached:");
  });

  it("keeps the label on the message Ask again sends, as a reload would draw it", async () => {
    await mount([replayTextTurn("one"), replayTextTurn("two")]);
    await attachNote();
    await ui.send("first");
    await ui.idle();
    ui.$<HTMLButtonElement>('[aria-label="Ask again"]')?.click();
    await settle(30);
    expect(ui.calls()).toBe(2);
    expect(userBubbles()).toHaveLength(2);
    expect(userBubbles()[1]).toContain("Attached: Notes/Seed.md");
  });

  it("clears the chips when a queued message is sent", async () => {
    const held = holds();
    await mount([replayTextTurn("one", { hold: true }), replayTextTurn("two")], { waitForRelease: held.wait });
    await ui.send("first");
    await attachNote();
    await ui.queue("queued");
    expect(attachmentChips()).toHaveLength(1);
    await held.release();
    await ui.idle();
    expect(attachmentChips()).toEqual([]);
    expect(userBubbles()[1]).toContain("Attached:");
  });

  it("clears the chips when the message is steered", async () => {
    const held = holds();
    await mount([replayTextTurn("one", { hold: true }), replayTextTurn("two")], { waitForRelease: held.wait });
    await ui.send("first");
    await attachNote();
    await ui.send("steer this");
    expect(attachmentChips()).toEqual([]);
    await held.release();
    await ui.idle();
  });

  it("puts the chips back when a steered message comes back unsent", async () => {
    const held = holds();
    await mount([replayTextTurn("one", { hold: true })], { waitForRelease: held.wait });
    await ui.send("first");
    await attachNote();
    await ui.send("steer this");
    ui.$<HTMLButtonElement>('[data-ac="stop"]')?.click();
    await held.release();
    await ui.idle();
    expect(composer().value).toBe("steer this");
    expect(attachmentChips()).toHaveLength(1);
  });

  it("forgets a steer's chips once the model has the message", async () => {
    const held = holds();
    await mount([replayTextTurn("one", { hold: true }), replayTextTurn("two")], { waitForRelease: held.wait });
    await ui.send("first");
    await attachNote();
    await ui.send("steer this");
    await held.release();
    await ui.idle();
    const view = ui.view as unknown as { tabs: Array<{ state: { steeredAttachments: unknown[] } }> };
    expect(ui.calls()).toBe(2);
    expect(view.tabs[0].state.steeredAttachments).toEqual([]);
  });

  it("keeps the text and the chips together when the send does not happen", async () => {
    await mount([], { settings: { openrouterApiKey: "" } });
    await attachNote();
    await ui.send("blocked");
    await ui.idle();
    expect(ui.calls()).toBe(0);
    expect(attachmentChips()).toHaveLength(1);
    expect(composer().value).toBe("blocked");
  });

  it("keeps the chips when a local slash command runs", async () => {
    await mount([]);
    await attachNote();
    await ui.send("/help");
    await ui.idle();
    expect(attachmentChips()).toHaveLength(1);
  });
});

describe("an attached image after a redraw", () => {
  const labels = () => ui.$$(".agentic-chat-user-attachments").map((el) => el.textContent);
  const redraw = async () => {
    const view = ui.view as unknown as { service: { getMessages(): unknown[] }; transcript: { renderTranscript(messages: unknown[]): void } };
    view.transcript.renderTranscript(view.service.getMessages());
    await settle();
  };

  it("keeps the name in the Attached line, after the notes, as when it was sent", async () => {
    await mount([replayTextTurn("one")], { settings: { openrouterModel: "google/gemini-2.5-flash" } });
    // The mounted vault has no binary reads of its own.
    (ui.app.vault as unknown as { readBinary(): Promise<ArrayBuffer> }).readBinary = async () => new Uint8Array([137, 80, 78, 71]).buffer;
    await attachNote("Pics/photo.png");
    await attachNote();
    await ui.send("what is this?");
    await ui.idle();
    expect(labels()).toEqual(["Attached: Notes/Seed.md, Pics/photo.png"]);
    await redraw();
    expect(labels()).toEqual(["Attached: Notes/Seed.md, Pics/photo.png"]);
  });

  it("names it on the message Ask again sends, and its redrawn thumbnail opens it", async () => {
    await mount([replayTextTurn("one"), replayTextTurn("two")], { settings: { openrouterModel: "google/gemini-2.5-flash" } });
    (ui.app.vault as unknown as { readBinary(): Promise<ArrayBuffer> }).readBinary = async () => new Uint8Array([137, 80, 78, 71]).buffer;
    await attachNote("Pics/photo.png");
    await ui.send("what is this?");
    await ui.idle();
    ui.$<HTMLButtonElement>('[aria-label="Ask again"]')?.click();
    await settle(30);
    expect(labels()).toEqual(["Attached: Pics/photo.png", "Attached: Pics/photo.png"]);
    await redraw();
    ui.$$(".agentic-chat-user img.is-openable").at(-1)?.click();
    await settle();
    expect(ui.app.workspace.opened).toEqual(["Pics/photo.png"]);
  });
});
