import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn, replayToolCallTurn, type ReplayTurn } from "../../src/agent/replay-stream";
import { ApprovalCard } from "../../src/ui/approval-card";
import { fakeApp, mountChatView, seedFile, settle, type MountedChatView, type MountOptions } from "./support/mount-chat-view";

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
const failedText = () => ui.$$(".agentic-chat-activity-fail").map((el) => el.textContent).join("");

async function attachNote(path = "Notes/Seed.md"): Promise<void> {
  await seedFile(ui.app, path, "seed body");
  ui.view.attachVaultEntryFromMenu(ui.app.vault.getFileByPath(path) as never);
  await settle();
}

describe("approval card with a path that is not allowed", () => {
  it.each([
    ["write", { path: "../outside.md", content: "x" }],
    ["write", { path: "/tmp/outside.md", content: "x" }],
    ["write", { path: "", content: "x" }],
    ["delete", { path: "../outside.md" }],
    ["rename", { path: "Notes/a.md", newPath: "../outside.md" }],
    ["set_properties", { path: "../outside.md", properties: {} }],
    ["download_file", { url: "https://example.com/a.png", path: "/tmp/a.png" }],
  ])("%s %j says the path is not allowed and keeps its controls", async (toolName, args) => {
    const card = new ApprovalCard({ app: fakeApp().app, request: { toolName, label: toolName, args } as never });
    document.body.appendChild(card.el);
    await settle();
    expect(card.el.querySelector(".agentic-chat-approval-blocked")?.textContent).toContain("not allowed");
    expect(card.el.querySelector('[data-ac="approval-deny"]')).not.toBeNull();
    card.stop();
  });

  it("cannot be allowed, by button or by Enter; Deny still works", async () => {
    const args = { path: "../outside.md", content: "x" };
    const card = new ApprovalCard({ app: fakeApp().app, request: { toolName: "write", label: "write", args } as never });
    document.body.appendChild(card.el);
    expect(card.el.querySelector<HTMLButtonElement>('[data-ac="approval-allow"]')?.disabled).toBe(true);
    expect(card.el.querySelector<HTMLButtonElement>('[data-ac="approval-always"]')?.disabled).toBe(true);
    card.el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(card.settled).toBe(false);
    const deny = card.el.querySelector<HTMLButtonElement>('[data-ac="approval-deny"]') as HTMLButtonElement;
    deny.click();
    deny.click();
    expect(await card.choice).toMatchObject({ approved: false });
  });

  it("leaves an MCP tool's own path argument alone", async () => {
    const card = new ApprovalCard({ app: fakeApp().app, request: { toolName: "mcp__files__stat", label: "stat", args: { path: "/etc" } } as never });
    document.body.appendChild(card.el);
    await settle();
    expect(card.el.querySelector(".agentic-chat-approval-blocked")).toBeNull();
    card.stop();
  });
});

describe("denied and stopped calls", () => {
  const write = replayToolCallTurn("call-1", "write", { path: "Notes/new.md", content: "hello" });

  async function waitingCard(): Promise<HTMLElement> {
    await ui.send("create a note");
    await settle();
    return ui.$('[data-ac="approval"]') as HTMLElement;
  }

  it("does not count a denied call as failed", async () => {
    await mount([write, replayTextTurn("ok")], { approve: undefined });
    const card = await waitingCard();
    const deny = card.querySelector<HTMLButtonElement>('[data-ac="approval-deny"]') as HTMLButtonElement;
    deny.click();
    const reason = card.querySelector<HTMLTextAreaElement>("textarea") as HTMLTextAreaElement;
    reason.value = "not this one";
    deny.click();
    await ui.idle();
    expect(ui.$('[data-ac="step-approval"]')?.textContent).toBe("Denied by you");
    expect(failedText()).toBe("");
  });

  it("does not count a stopped call as failed", async () => {
    await mount([write], { approve: undefined });
    await waitingCard();
    ui.$<HTMLButtonElement>('[data-ac="stop"]')?.click();
    await ui.idle();
    expect(failedText()).toBe("");
  });

  it("does not count a call a per-tool Deny blocked as failed, and says why", async () => {
    // Deny set while a turn runs: the tool was in that turn's list, so the gate
    // blocks the call. Later turns do not list it at all (#541).
    const held = holds();
    await mount([{ ...write, hold: true }, replayTextTurn("ok")], {
      settings: { approval: { mutating: "ask", perTool: {} } as never },
      waitForRelease: held.wait,
    });
    const sent = ui.send("create a note");
    await settle();
    ui.settings.approval.perTool = { write: "deny" };
    await held.release();
    await sent;
    await ui.idle();
    expect(ui.$('[data-ac="step-approval"]')?.textContent).toBe("Blocked by your settings");
    expect(failedText()).toBe("");
  });

  it("still counts a call that failed", async () => {
    await mount([replayToolCallTurn("call-1", "read", { path: "Notes/missing.md" }), replayTextTurn("ok")]);
    await ui.send("read it");
    await ui.idle();
    expect(failedText()).toBe("· 1 failed");
  });
});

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

  it("while the agent runs, a chosen command is routed like a normal send", async () => {
    const held = holds();
    await mount([replayTextTurn("answer", { hold: true })], { waitForRelease: held.wait });
    await typeAndOpen("/he");
    // The turn starts while the menu is still open.
    const view = ui.view as unknown as { service: { sendPrompt: (text: string) => Promise<void> } };
    void view.service.sendPrompt("background turn");
    await settle();
    await press("Enter");
    expect(ui.root.textContent).toContain("Wait for the agent to finish before running a slash command.");
    expect(helpShown()).toBe(false);
    await held.release();
    await ui.idle();
  });
});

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

describe("queued messages", () => {
  it("sends a message that was queued while an earlier queued message ran", async () => {
    const held = holds();
    await mount(
      [replayTextTurn("one", { hold: true }), replayTextTurn("two", { hold: true }), replayTextTurn("three")],
      { waitForRelease: held.wait },
    );
    await ui.send("first");
    await ui.queue("second");
    await held.release();
    await ui.queue("third");
    await held.release();
    await ui.idle();
    expect(ui.calls()).toBe(3);
    expect(userBubbles()).toEqual(["first", "second", "third"]);
    expect(ui.$(".agentic-chat-chip.is-pending")).toBeNull();
  });
});
