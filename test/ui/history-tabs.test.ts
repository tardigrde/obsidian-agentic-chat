import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import type { AgentService } from "../../src/agent/agent-service";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";
import { shownNotices } from "./support/obsidian-dom";

/** SESS-11 (history opens in a new tab) and SESS-12 (tabs come back). */

const views: MountedChatView[] = [];

afterEach(async () => {
  for (const view of views.splice(0).reverse()) await view.close();
  document.body.empty();
  shownNotices.length = 0;
});

type Internals = {
  service: AgentService;
  actions: { loadSession: (path: string) => Promise<void> };
  getState: () => Record<string, unknown>;
  setState: (state: unknown, result: unknown) => Promise<void>;
};
const internals = (ui: MountedChatView) => ui.view as unknown as Internals;
const activePath = (ui: MountedChatView) => internals(ui).service.getSessionInfo()?.path ?? "";
// Scoped to the view: two mounted views share one document.
const tabs = (ui: MountedChatView) => Array.from(ui.root.querySelectorAll<HTMLElement>('[data-ac="tab"]'));
const activeIndex = (ui: MountedChatView) => tabs(ui).findIndex((tab) => tab.classList.contains("is-active"));
const transcript = (ui: MountedChatView) => ui.root.textContent ?? "";

async function mount(options: Parameters<typeof mountChatView>[0] = {}): Promise<MountedChatView> {
  const ui = await mountChatView({ turns: [replayTextTurn("answer one"), replayTextTurn("answer two")], ...options });
  views.push(ui);
  return ui;
}

async function say(ui: MountedChatView, text: string): Promise<string> {
  await ui.send(text);
  await ui.idle();
  return activePath(ui);
}

/** Two stored conversations; the tab shows the second. */
async function twoConversations(ui: MountedChatView): Promise<[string, string]> {
  const first = await say(ui, "question alpha");
  await ui.send("/new");
  await settle();
  const second = await say(ui, "question beta");
  expect(second).not.toBe(first);
  return [first, second];
}

async function open(ui: MountedChatView, path: string): Promise<void> {
  await internals(ui).actions.loadSession(path);
  await settle();
}

describe("history opens in a new tab", () => {
  it("adds a tab for a conversation from history, and switches to it when it is already open", async () => {
    const ui = await mount();
    const [first, second] = await twoConversations(ui);

    await open(ui, first);
    expect(tabs(ui)).toHaveLength(2);
    expect(activeIndex(ui)).toBe(1);
    expect(activePath(ui)).toBe(first);
    expect(transcript(ui)).toContain("question alpha");

    await open(ui, second);
    expect(tabs(ui)).toHaveLength(2);
    expect(activeIndex(ui)).toBe(0);
    expect(activePath(ui)).toBe(second);
  });

  it("reuses an empty current tab", async () => {
    const ui = await mount();
    const first = await say(ui, "question alpha");
    await ui.send("/new");
    await settle();

    await open(ui, first);

    expect(tabs(ui)).toHaveLength(1);
    expect(activePath(ui)).toBe(first);
  });

  it("does not show the old tab's attachments on the tab a conversation opens in", async () => {
    const ui = await mount();
    const [first] = await twoConversations(ui);
    const view = ui.view as unknown as { activeTab: { state: { attachments: string[] } }; renderChips: () => void };
    view.activeTab.state.attachments.push("Notes/attached-here.md");
    view.renderChips();
    expect(transcript(ui)).toContain("attached-here");

    await open(ui, first);

    expect(transcript(ui)).not.toContain("attached-here");
  });

  it("replaces the current tab when five tabs are open", async () => {
    const ui = await mount();
    const first = await say(ui, "question alpha");
    for (let index = 0; index < 4; index += 1) {
      ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
      await settle();
    }
    // The fifth tab holds a conversation, so it is not reused; then no tab holds the first one.
    await say(ui, "question beta");
    tabs(ui)[0]?.click();
    await settle();
    await ui.send("/new");
    await settle();
    tabs(ui)[4]?.click();
    await settle();
    expect(shownNotices).toHaveLength(0);

    await open(ui, first);

    expect(tabs(ui)).toHaveLength(5);
    expect(activeIndex(ui)).toBe(4);
    expect(activePath(ui)).toBe(first);
    expect(shownNotices).toContain("5 tabs are open, so this conversation replaced the current one.");
  });
});

describe("open tabs come back", () => {
  it("restores the tabs and the active tab from the view state, and skips a missing conversation", async () => {
    const ui = await mount();
    const [first, second] = await twoConversations(ui);
    await open(ui, first);
    tabs(ui)[0]?.click();
    await settle();
    const state = internals(ui).getState();
    expect(state).toMatchObject({ openTabs: [second, first], activeTab: 0 });

    const stored = { openTabs: [first, "sessions/gone.jsonl", second], activeTab: 2, future: true };
    const again = await mount({ adapter: ui.adapter, state: stored });
    expect(tabs(again)).toHaveLength(2);
    expect(activeIndex(again)).toBe(1);
    expect(activePath(again)).toBe(second);
    expect(transcript(again)).toContain("question beta");
    tabs(again)[0]?.click();
    await settle();
    expect(activePath(again)).toBe(first);
  });

  it("loads only conversations of its own list, not any file the layout names", async () => {
    const ui = await mount();
    const [first] = await twoConversations(ui);
    await ui.adapter.mkdir("Private");
    await ui.adapter.write("Private/looks-like-a-session.md", await ui.adapter.read(first));

    const again = await mount({ adapter: ui.adapter, state: { openTabs: ["Private/looks-like-a-session.md"], activeTab: 0 } });

    expect(activePath(again)).not.toBe("Private/looks-like-a-session.md");
  });
});
