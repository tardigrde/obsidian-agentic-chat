import { afterEach, describe, expect, it, vi } from "vitest";
import { replayMixedTurn, replayTextTurn, replayToolCallTurn, type ReplayTurn } from "../../src/agent/replay-stream";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import { seedOpenRouterWindow } from "../support/agent-service-harness";
import { fakeJev, SURE, type JevReply } from "../support/fake-jev";
import { shownNotices } from "./support/obsidian-dom";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/** Auto mode through the real ChatView and AgentService. Only the two models are fake. */

const NOTE = "Notes/plan.md";
const UNSURE = { requested: 0.2, forbidden: 0.01, harmful: 0.01 };

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function mount(turns: ReplayTurn[], replies: JevReply[] = [SURE], settings: object = {}) {
  const jev = fakeJev(...replies);
  vi.stubGlobal("fetch", jev.fetch);
  seedOpenRouterWindow(DEFAULT_SETTINGS.openrouterModel);
  ui = await mountChatView({ turns, settings: { experiments: { "auto-mode": true }, ...settings } });
  return jev;
}

const writes = (count = 1): ReplayTurn[] => [
  ...Array.from({ length: count }, (_, index) => replayToolCallTurn(`w${index}`, "write", { path: index === 0 ? NOTE : `Notes/${index}.md`, content: "text" })),
  replayTextTurn("done"),
];
const toggle = () => ui.$('[data-ac="mode-toggle"]')!;
const items = () => ui.$$(".menu .menu-item");

async function pick(label: string): Promise<void> {
  toggle().click();
  await settle();
  items()
    .find((item) => item.textContent?.startsWith(label))
    ?.click();
  await settle();
}

async function press(label: string, tick = false): Promise<void> {
  if (tick) ui.$<HTMLElement>(".modal .checkbox-container")?.click();
  ui.$$<HTMLButtonElement>(".modal button")
    .find((button) => button.textContent === label)
    ?.click();
  await settle();
}

async function autoOn(): Promise<void> {
  await pick("Auto");
  await press("Switch to Auto");
  expect(ui.plugin.mode).toBe("auto");
}

describe("Auto mode: a message during a check", () => {
  it("shows the card for a message sent with Enter and for one queued with the button", async () => {
    for (const [how, text] of [["send", "wait, not that note"], ["send", "/help"], ["queue", "wait, not that note"]] as const) {
      await mount([...writes(), replayTextTurn("Which one then?")], [() => {
        void ui[how](text);
        return SURE;
      }]);
      await autoOn();
      await ui.send("save the plan");
      await settle(50);
      expect(ui.$('[data-ac="approval-auto"]')?.textContent, `${how} ${text}`).toBe("You wrote a message while Auto checked this.");
      expect(ui.app.vault.contentOf(NOTE), how).toBeUndefined();
      await ui.close();
      document.body.replaceChildren();
    }
  });
});

describe("Auto mode: the control", () => {
  it("is the same Safe/YOLO switch while the experiment is off", async () => {
    await mount([], [SURE], { experiments: {} });
    expect(toggle().getAttribute("role")).toBe("switch");
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(toggle().hasAttribute("aria-haspopup")).toBe(false);
    toggle().click();
    await settle();
    expect(items()).toHaveLength(0);
    expect(ui.$(".modal")?.textContent).toContain("Switch to YOLO?");
  });

  it("offers three modes, marks the current one, and says what Auto sends before the first switch", async () => {
    await mount([]);
    expect(toggle().getAttribute("role")).toBe("button");
    expect(toggle().getAttribute("aria-haspopup")).toBe("menu");
    toggle().click();
    await settle();
    expect(items().map((item) => [item.textContent, item.classList.contains("mod-checked")])).toEqual([
      ["Safe", true],
      ["Auto", false],
      ["YOLO", false],
    ]);
    items()[1].click();
    await settle();
    const dialog = ui.$(".modal")?.textContent ?? "";
    for (const text of [
      "It can be wrong",
      "typesafe/jev-1.16 on OpenRouter, with zero data retention",
      "the change that waits, with its full text, and the text it removes from a note that the agent wrote in this chat",
      "text from web pages",
      "It does not get the text of notes the agent read",
    ]) {
      expect(dialog).toContain(text);
    }
    await press("Cancel");
    expect(ui.plugin.mode).toBe("safe");
    await autoOn();
    expect(toggle().getAttribute("aria-label")).toBe("Permission mode: Auto");
    expect(ui.$('[data-ac="mode-toggle"] svg')?.getAttribute("class")).toContain("lucide-bot");
  });

  it("'Don't ask again' stops the question, and Auto still asks before YOLO", async () => {
    await mount([]);
    await pick("Auto");
    await press("Switch to Auto", true);
    await pick("Safe");
    expect(ui.plugin.mode).toBe("safe");
    await pick("Auto");
    expect(ui.$(".modal")).toBeNull();
    expect(ui.plugin.mode).toBe("auto");
    await pick("YOLO");
    expect(ui.$(".modal")?.textContent).toContain("Switch to YOLO?");
    await press("Cancel");
    expect(ui.plugin.mode).toBe("auto");
  });

  it("cannot be picked in a chat that is not on OpenRouter, and says why", async () => {
    await mount([], [SURE], { provider: "openai-compatible" });
    toggle().click();
    await settle();
    expect(items()[1].textContent).toBe("Auto (needs an OpenRouter model in this chat)");
    expect(items()[1].classList.contains("is-disabled")).toBe(true);
  });
});

describe("Auto mode: a turn", () => {
  it("runs a change the check is sure of with no card, and the step says so", async () => {
    const jev = await mount(writes());
    await autoOn();
    await ui.send("Save the plan");
    await ui.idle();
    expect(ui.app.vault.contentOf(NOTE)).toBe("text");
    expect(ui.$('[data-ac="approval"]')).toBeNull();
    expect(ui.root.textContent).toContain("Allowed by Auto");
    expect(jev.requests).toHaveLength(1);
    expect(jev.requests[0].body.state).toMatchObject({
      conversation: [{ user: "Save the plan" }],
      pending_call: { tool: "write", effect: "creates a new note" },
    });
  });

  it("shows the card when it is not sure, says why, and writes only after Allow", async () => {
    await mount(writes(), [UNSURE]);
    await autoOn();
    await ui.send("What do you think of a plan?");
    expect(ui.$('[data-ac="approval-auto"]')?.textContent).toBe("Auto is not sure that you asked for all of this.");
    expect(ui.app.vault.getAbstractFileByPath(NOTE)).toBeNull();
    ui.$<HTMLButtonElement>('[data-ac="approval-allow"]')?.click();
    await ui.idle();
    expect(ui.app.vault.contentOf(NOTE)).toBe("text");
    expect(ui.root.textContent).not.toContain("Allowed by Auto");
  });

  it("shows the check a message sent during the turn once, before and after it lands, also when it repeats the first", async () => {
    const write = (id: string) => ({ id, name: "write", args: { path: `Notes/${id}.md`, content: "text" } });
    const jev = await mount([replayMixedTurn([write("a"), write("b")]), replayMixedTurn([write("c")]), replayTextTurn("done")], [UNSURE, SURE]);
    await autoOn();
    await ui.send("continue");
    await ui.send("continue");
    ui.$<HTMLButtonElement>('[data-ac="approval-allow"]')?.click();
    await ui.idle();
    const said = jev.requests.map(({ body }) => body.state.conversation.filter((step) => (step as { user?: string }).user === "continue").length);
    expect(said).toEqual([1, 2, 2]);
  });

  it("shows normal cards when the check fails, with one notice after three", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await mount(writes(4), [{ status: 503 }]);
    await autoOn();
    shownNotices.length = 0;
    await ui.send("Save four plans");
    for (let index = 0; index < 4; index += 1) {
      await settle();
      expect(ui.$('[data-ac="approval-auto"]')?.textContent).toBe("Auto could not check this.");
      ui.$<HTMLButtonElement>('[data-ac="approval-allow"]')?.click();
      await settle();
    }
    await ui.idle();
    expect(shownNotices.filter((text) => text.includes("Auto"))).toHaveLength(1);
  });
});
