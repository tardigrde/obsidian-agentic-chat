import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, seedFile, settle, type MountedChatView, type MountOptions } from "./support/mount-chat-view";

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  document.body.empty();
});

async function mount(turns: Parameters<typeof mountChatView>[0] extends infer O ? O extends { turns?: infer T } ? T : never : never, options: Omit<MountOptions, "turns"> = {}): Promise<void> {
  ui = await mountChatView({ turns, ...options });
}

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

describe("P2 composer and live edit", () => {
  it("A01-M27: recalling history while a prompt is queued updates the pending chip preview", async () => {
    const held = holds();
    await mount([replayTextTurn("one", { hold: true })], { waitForRelease: held.wait });
    await ui!.send("first");
    await settle();
    await ui!.queue("queued A");
    const input = ui!.$<HTMLTextAreaElement>('[data-ac="composer-input"]')!;
    const chipText = () => ui!.$(".agentic-chat-chip.is-pending")?.textContent ?? "";
    expect(chipText()).toContain("queued A");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    await settle();
    expect(input.value).toBe("first");
    expect(chipText()).toContain("first");
    expect(chipText()).not.toContain("queued A");
    await held.release();
    await ui!.idle();
  });

  it("A01-M34: clicking the live just-sent bubble while streaming shows why it cannot be edited", async () => {
    const held = holds();
    await mount([replayTextTurn("one", { hold: true })], { waitForRelease: held.wait });
    await ui!.send("first");
    await settle();
    const bubble = ui!.$('[data-ac="user-message"]') as HTMLElement | null;
    expect(bubble).not.toBeNull();
    bubble!.click();
    await settle();
    expect(ui!.$('[data-ac="status"]')?.textContent ?? "").toContain("Wait for the current turn to finish");
    await held.release();
    await ui!.idle();
  });

  it("A06-M11: editing a sent turn restores its attachments as chips and resends them", async () => {
    await mount([replayTextTurn("answer"), replayTextTurn("answer two")]);
    const file = await seedFile(ui!.app, "Notes/One.md", "UNIQUE RESTORED BODY");
    ui!.view.attachVaultEntryFromMenu(file as never);
    await ui!.send("hello");
    await ui!.idle();
    const bubble = ui!.$('[data-ac="user-message"]') as HTMLElement | null;
    expect(bubble).not.toBeNull();
    bubble!.click();
    await settle();
    const labels = () =>
      ui!.$(".agentic-chat-chips")?.textContent ?? "";
    expect(labels()).toContain("Notes/One.md");
    await ui!.send("hello edited");
    await ui!.idle();
    const service = (ui!.view as unknown as { service: { getMessages(): unknown[] } }).service;
    const messages = service.getMessages();
    const edited = messages.find((message) => JSON.stringify(message).includes("hello edited"));
    expect(JSON.stringify(edited)).toContain("UNIQUE RESTORED BODY");
    expect(labels()).not.toContain("Notes/One.md");
  });

  it("A01-M34: clicking a sent bubble while a new send still prepares says to wait", async () => {
    await mount([replayTextTurn("answer one"), replayTextTurn("answer two")]);
    await ui!.send("first");
    await ui!.idle();
    const service = (ui!.view as unknown as { service: { initialize: () => Promise<void> } }).service;
    const original = service.initialize.bind(service);
    let release!: () => void;
    service.initialize = () => new Promise<void>((resolve) => { release = resolve; });
    await ui!.send("second");
    await settle();
    const bubble = ui!.$('[data-ac="user-message"]') as HTMLElement;
    bubble.click();
    await settle();
    expect(ui!.$('[data-ac="status"]')?.textContent ?? "").toContain("Wait for the current turn to finish");
    expect(ui!.$<HTMLTextAreaElement>('[data-ac="composer-input"]')!.value).toBe("");
    release();
    service.initialize = original;
    await ui!.idle();
  });

  it("A06-M11: editing a sent selection restores only the selection, never the whole note", async () => {
    await mount([replayTextTurn("answer"), replayTextTurn("answer two")]);
    await seedFile(ui!.app, "Notes/Secret.md", "TOP SECRET LINE 1\nvisible selection line\nTOP SECRET LINE 3");
    ui!.view.attachSelectionFromMenu("visible selection line", "Notes/Secret.md", { from: 2, to: 2 });
    await ui!.send("read it");
    await ui!.idle();
    const bubble = ui!.$('[data-ac="user-message"]') as HTMLElement | null;
    expect(bubble).not.toBeNull();
    bubble!.click();
    await settle();
    await ui!.send("read it again");
    await ui!.idle();
    const service = (ui!.view as unknown as { service: { getMessages(): unknown[] } }).service;
    const edited = service.getMessages().find((message) => JSON.stringify(message).includes("read it again"));
    expect(JSON.stringify(edited)).toContain("visible selection line");
    expect(JSON.stringify(edited)).not.toContain("TOP SECRET LINE 1");
  });
});
