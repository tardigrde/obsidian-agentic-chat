import { afterEach, describe, expect, it } from "vitest";
import type { AgentService } from "../../src/agent/agent-service";
import { replayTextTurn, replayToolCallTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";
import { shownNotices } from "./support/obsidian-dom";

const views: MountedChatView[] = [];

afterEach(async () => {
  for (const view of views.splice(0).reverse()) await view.close();
  document.body.empty();
  shownNotices.length = 0;
});

type Internals = {
  service: AgentService;
  tabs: Array<{ service: AgentService; state: { attachments: string[]; queued: Array<{ text: string }>; draft: string } }>;
  activeTab: { state: { attachments: string[]; queued: Array<{ text: string }>; draft: string } };
  actions: { deleteSessionFromList: (path: string) => Promise<void> };
  getState: () => Record<string, unknown>;
  renderChips: () => void;
};

const internals = (ui: MountedChatView) => ui.view as unknown as Internals;
const tabs = (ui: MountedChatView) => Array.from(ui.root.querySelectorAll<HTMLElement>('[data-ac="tab"]'));
const activePath = (ui: MountedChatView) => internals(ui).service.getSessionInfo()?.path ?? "";

async function mount(options: Parameters<typeof mountChatView>[0] = {}): Promise<MountedChatView> {
  const ui = await mountChatView({ turns: [replayTextTurn("answer one"), replayTextTurn("answer two")], ...options });
  views.push(ui);
  return ui;
}

describe("P3 session and tab identity", () => {
  it("A02-M9: a waiting ask_user card survives switching tabs", async () => {
    const ui = await mount({
      turns: [
        replayToolCallTurn("call-1", "ask_user", { question: "Which folder should I use?", choices: ["Notes", "Archive"] }),
        replayTextTurn("Using the folder you chose."),
      ],
    });
    await ui.send("file this note");
    await settle();
    expect(ui.$(".agentic-chat-ask-question")?.textContent).toBe("Which folder should I use?");

    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    tabs(ui)[0]?.click();
    await settle();

    expect(ui.$(".agentic-chat-ask-question")?.textContent).toBe("Which folder should I use?");
    ui.$$<HTMLButtonElement>(".agentic-chat-ask-choice")[1].click();
    await ui.idle();
    expect(ui.calls()).toBe(2);
    expect(ui.$(".agentic-chat-assistant:last-child .agentic-chat-text")?.textContent).toContain("Using the folder you chose.");
  });

  it("A03-M5: deleting the open conversation resets the pane to the fresh session", async () => {
    const ui = await mount();
    await ui.send("question alpha unique");
    await ui.idle();
    const path = activePath(ui);
    expect(ui.root.textContent).toContain("question alpha unique");

    await internals(ui).actions.deleteSessionFromList(path);
    await settle();

    expect(internals(ui).service.getMessages()).toHaveLength(0);
    expect(ui.root.textContent).not.toContain("question alpha unique");
  });

  it("A03-M6: a late session swap in tab A does not reset tab B", async () => {
    let releaseBetaTurn!: () => void;
    const betaGate = new Promise<void>((resolve) => {
      releaseBetaTurn = resolve;
    });
    const ui = await mount({
      turns: [replayTextTurn("alpha answer"), { ...replayTextTurn("beta answer"), hold: true }],
      waitForRelease: () => betaGate,
    });
    try {
      await ui.send("alpha question");
      await ui.idle();
      ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
      await settle();
      await ui.send("beta question");
      await settle();
      await ui.queue("beta follow-up");
      internals(ui).activeTab.state.attachments.push("Notes/beta-chip.md");
      internals(ui).renderChips();
      expect(internals(ui).activeTab.state.queued.map((message) => message.text)).toEqual(["beta follow-up"]);

      tabs(ui)[0]?.click();
      await settle();
      let releaseCreate!: () => void;
      const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      const adapter = ui.adapter as unknown as { write: (path: string, data: string) => Promise<void> };
      const originalWrite = adapter.write.bind(adapter);
      let armed = true;
      adapter.write = async (path: string, data: string) => {
        if (armed && path.startsWith("sessions/")) {
          armed = false;
          await createGate;
        }
        return originalWrite(path, data);
      };
      await ui.send("/new");
      tabs(ui)[1]?.click();
      await settle();
      releaseCreate();
      await settle(40);

      const state = internals(ui).activeTab.state;
      expect(ui.root.textContent).toContain("beta question");
      expect(ui.root.textContent).toContain("beta-chip");
      expect(state.attachments).toEqual(["Notes/beta-chip.md"]);
      expect(state.queued.map((message) => message.text)).toEqual(["beta follow-up"]);
    } finally {
      releaseBetaTurn();
      await settle();
    }
  });

  it("A03-M14: a background spend-cap error shows on switch-back", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ui = await mount({
      turns: [replayTextTurn("working answer", { hold: true, usage: { input: 100, output: 50, cost: { total: 1 } } })],
      waitForRelease: () => held,
      settings: { notifications: { enabled: true, costAlertUsd: 0, costCapUsd: 0.01, totalCapUsd: 0 } },
    });
    await ui.send("expensive question");
    await settle();
    const tab1Service = internals(ui).tabs[0]?.service;
    expect(tab1Service?.isStreaming()).toBe(true);
    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    release();
    for (let i = 0; i < 50 && tab1Service?.isStreaming(); i += 1) await settle(2);
    await settle();
    expect(tab1Service?.getError()).toMatch(/Spend cap/);

    tabs(ui)[0]?.click();
    await settle();
    expect(ui.root.textContent).toContain("Spend cap");
  });

  it("A03-M23: a tab with no message is not stored or restored", async () => {
    const ui = await mount();
    await ui.send("question alpha");
    await ui.idle();
    const conversation = activePath(ui);
    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    expect(tabs(ui)).toHaveLength(2);
    const state = internals(ui).getState() as { openTabs: string[] };
    expect(state.openTabs).toEqual([conversation]);

    const again = await mount({ adapter: ui.adapter, state, turns: [] });
    expect(tabs(again)).toHaveLength(1);
  });

  it("A03-M26: a saved tab that cannot load shows a notice", async () => {
    const ui = await mount();
    await ui.send("question alpha");
    await ui.idle();
    const good = activePath(ui);
    await ui.adapter.write("sessions/broken.jsonl", "not a session\n");
    await ui.close();

    const again = await mount({
      adapter: ui.adapter,
      state: { openTabs: ["sessions/broken.jsonl", good], activeTab: 1 },
      turns: [],
    });

    expect(shownNotices.some((notice) => notice.includes("saved tab could not be restored"))).toBe(true);
    expect(again.root.textContent).toContain("question alpha");
  });

  it("A03-M27: the tab menu hides Close current tab when only one tab is open", async () => {
    const ui = await mount();
    ui.$<HTMLButtonElement>('[data-ac="tab-overflow"]')?.click();
    await settle();
    const menuText = () => ui.root.querySelector('[data-ac="tab-menu"]')?.textContent ?? "";
    expect(menuText()).not.toContain("Close current tab");
    ui.$<HTMLButtonElement>('[data-ac="tab-overflow"]')?.click();
    await settle();

    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    ui.$<HTMLButtonElement>('[data-ac="tab-overflow"]')?.click();
    await settle();
    expect(menuText()).toContain("Close current tab");
  });

  it("A03-M21: double-clicking History while the list reads stacks one modal", async () => {
    const ui = await mount();
    await ui.send("a question");
    await ui.idle();
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const adapter = ui.adapter as unknown as { read: (path: string) => Promise<string> };
    const originalRead = adapter.read.bind(adapter);
    let armed = true;
    adapter.read = async (path: string) => {
      if (armed && path.startsWith("sessions/")) {
        armed = false;
        await listGate;
      }
      return originalRead(path);
    };

    const history = ui.$<HTMLButtonElement>('[aria-label="Conversation history"]');
    history?.click();
    await settle(2);
    history?.click();
    await settle(2);
    releaseList();
    await settle(40);

    expect(document.querySelectorAll(".modal")).toHaveLength(1);
  });
});
