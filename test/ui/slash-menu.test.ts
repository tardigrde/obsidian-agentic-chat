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
const composer = () => ui.$<HTMLTextAreaElement>('[data-ac="composer-input"]') as HTMLTextAreaElement;

describe("slash menu", () => {
  async function typeAndOpen(text: string): Promise<void> {
    const input = composer();
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  const press = async (key: string) => {
    composer().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await settle();
  };
  const helpShown = () => ui.root.textContent?.includes("start a new conversation") === true;

  it("Enter runs the highlighted command at once", async () => {
    await mount([]);
    await typeAndOpen("/he");
    await press("Enter");
    expect(composer().value).toBe("");
    expect(helpShown()).toBe(true);
    expect(ui.calls()).toBe(0);
  });

  it("a click on a command runs it at once", async () => {
    await mount([]);
    await typeAndOpen("/he");
    ui.$(".agentic-chat-autocomplete-item")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await settle();
    expect(composer().value).toBe("");
    expect(helpShown()).toBe(true);
  });

  it("Tab only completes", async () => {
    await mount([]);
    await typeAndOpen("/he");
    await press("Tab");
    expect(composer().value).toBe("/help ");
    expect(helpShown()).toBe(false);
  });

  it.each([["/ski", "/skill "], ["/agen", "/agent "]])("Enter on %s only completes", async (typed, completed) => {
    await mount([]);
    await typeAndOpen(typed);
    await press("Enter");
    expect(composer().value).toBe(completed);
    expect(userBubbles()).toEqual([]);
    expect(ui.$(".agentic-chat-error")).toBeNull();
  });

  it("Enter right after more typing uses the typed text, not the old list", async () => {
    await mount([]);
    await typeAndOpen("/");
    const input = composer();
    input.value = "/help";
    input.setSelectionRange(5, 5);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // No wait: the list still shows every command, with /new highlighted.
    await press("Enter");
    expect(helpShown()).toBe(true);
  });

  it("keeps the highlighted row when a pending refresh finds the same list", async () => {
    await mount([]);
    await typeAndOpen("/");
    // A click schedules a refresh; the arrow and Enter land before it runs.
    composer().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    composer().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await press("Enter");
    expect(document.querySelector(".agentic-chat-session-list")).not.toBeNull();
  });

  it("while the agent runs, a chosen command is queued like a typed one", async () => {
    const held = holds();
    await mount([replayTextTurn("answer", { hold: true })], { waitForRelease: held.wait });
    await typeAndOpen("/he");
    // The turn starts while the menu is still open.
    const view = ui.view as unknown as { service: { sendPrompt: (text: string) => Promise<void> } };
    void view.service.sendPrompt("background turn");
    await settle();
    await press("Enter");
    expect(ui.root.textContent).toContain("Queued. It sends when this turn ends.");
    expect(composer().value).toContain("/help");
    expect(helpShown()).toBe(false);
    await held.release();
    await ui.idle();
  });
});
