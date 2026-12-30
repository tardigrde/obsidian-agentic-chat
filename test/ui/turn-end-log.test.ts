import { afterEach, describe, expect, it } from "vitest";
import { replayErrorTurn, replayTextTurn, replayToolCallTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/** The session file keeps why a turn did not finish, and each cost alert (rc.3 owner test, F7, F10 and F14). */

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
  document.body.empty();
});

interface AuditEvent { category?: string; action?: string; ended?: { cause?: string; message?: string }; costUsd?: number; alertUsd?: number }

async function auditEvents(): Promise<AuditEvent[]> {
  const { files } = await ui.adapter.list("sessions");
  const lines = (await Promise.all(files.map((file) => ui.adapter.read(file)))).flatMap((text) => text.trim().split("\n"));
  return lines.map((line) => JSON.parse(line) as { event?: AuditEvent }).flatMap((entry) => (entry.event ? [entry.event] : []));
}

const turnEnds = async () => (await auditEvents()).filter((event) => event.action === "agent_end").map((event) => event.ended);
const costs = { usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.02 } } };
const limits = (over: Partial<{ costAlertUsd: number; costCapUsd: number }>) => ({ notifications: { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0, ...over } });

describe("why a turn ended, in the session file", () => {
  it("keeps the provider's error after Retry removed the failed reply, with secrets cut", async () => {
    const key = ["sk", "live", "abcdefgh1234"].join("-");
    ui = await mountChatView({ turns: [replayErrorTurn(`This model is experiencing high demand. key=${key}`), replayTextTurn("Second try.")] });
    await ui.send("hello");
    await ui.idle();
    ui.$<HTMLButtonElement>('[aria-label="Retry the failed request"]')?.click();
    await ui.idle();
    expect(ui.root.textContent).toContain("Second try.");
    expect(ui.root.textContent).not.toContain("high demand");
    const ends = await turnEnds();
    expect(ends).toHaveLength(2);
    expect(ends[0]).toEqual({ cause: "error", message: expect.stringContaining("This model is experiencing high demand.") });
    expect(ends[0]?.message).not.toContain(key);
    expect(ends[1]).toBeUndefined();
  });

  it("names a spend cap stop with its text", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("Expensive.", costs)], settings: limits({ costCapUsd: 0.01 }) });
    await ui.send("hello");
    await ui.idle();
    expect(await turnEnds()).toEqual([{ cause: "spend_cap", message: expect.stringMatching(/^Spend cap of \$0\.01 reached/) }]);
  });

  it("saves one cost alert, with the cost and the limit", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("One.", costs), replayTextTurn("Two.", costs)], settings: limits({ costAlertUsd: 0.01 }) });
    await ui.send("first");
    await ui.idle();
    await ui.send("second");
    await ui.idle();
    const alerts = (await auditEvents()).filter((event) => event.category === "cost");
    expect(alerts).toEqual([expect.objectContaining({ action: "alert", costUsd: 0.02, alertUsd: 0.01 })]);
  });

  it("a chat that was closed while it worked says so when it opens again, with the message and Retry", async () => {
    const first = await mountChatView({ turns: [{ ...replayTextTurn("never shown"), hold: true }], waitForRelease: () => new Promise<void>(() => {}) });
    ui = first;
    await first.send("write a long story");
    await settle();
    await first.close();
    document.body.empty();
    ui = await mountChatView({ adapter: first.adapter });
    const { files } = await ui.adapter.list("sessions");
    const path = files.find((file) => file.endsWith(".jsonl")) ?? "";
    await (ui.view as unknown as { loadSession: (path: string) => Promise<void> }).loadSession(path);
    await settle();
    expect(ui.$(".agentic-chat-user")?.textContent).toContain("write a long story");
    expect(ui.root.textContent).toContain("Stopped: this chat was closed while it worked.");
    expect(ui.root.textContent).not.toMatch(/aborted/i);
    expect(ui.$('[aria-label="Retry the failed request"]')).not.toBeNull();
    expect(await turnEnds()).toContainEqual({ cause: "chat_closed" });
  });

  it("leaving the only chat while it works (close, /new) writes the reason in the old chat, and nothing in the new one", async () => {
    for (const leave of ["close", "/new"]) {
      ui = await mountChatView({ turns: [{ ...replayTextTurn("never shown"), hold: true }], waitForRelease: () => new Promise<void>(() => {}) });
      await ui.send("write a long story");
      await settle();
      const service = (ui.view as unknown as { service: { getSessionInfo(): { path?: string } | undefined } }).service;
      const path = service.getSessionInfo()?.path ?? "";
      if (leave === "/new") await ui.view.startNewConversation();
      else ui.view.closeTab(0);
      await settle();
      expect(service.getSessionInfo()?.path, leave).not.toBe(path);
      expect(ui.$(".agentic-chat-user"), leave).toBeNull();
      expect(await turnEnds(), leave).toEqual([{ cause: "chat_closed" }]);
      await (ui.view as unknown as { loadSession: (path: string) => Promise<void> }).loadSession(path);
      await settle();
      expect(ui.$(".agentic-chat-user")?.textContent, leave).toContain("write a long story");
      expect(ui.root.textContent, leave).toContain("Stopped: this chat was closed while it worked.");
      expect(ui.$('[aria-label="Retry the failed request"]'), leave).not.toBeNull();
      await ui.close();
      document.body.empty();
    }
  });

  const openAgain = async (path: string) => {
    await (ui.view as unknown as { loadSession: (path: string) => Promise<void> }).loadSession(path);
    await settle();
  };
  const activePath = () => (ui.view as unknown as { service: { getSessionInfo(): { path?: string } | undefined } }).service.getSessionInfo()?.path ?? "";
  const write = replayToolCallTurn("w1", "write", { path: "New.md", content: "text" });

  it("leaving a chat while a card waits writes nothing, and says why the turn ended, with Retry", async () => {
    ui = await mountChatView({ turns: [write, replayTextTurn("Went on.")] });
    await ui.send("write a note");
    await settle(50);
    expect(ui.$('[data-ac="approval"]')).not.toBeNull();
    const path = activePath();
    await ui.view.startNewConversation();
    await settle();
    expect(ui.root.textContent).not.toContain("this chat was closed");
    await openAgain(path);
    expect(ui.app.vault.contentOf("New.md")).toBeUndefined();
    expect(ui.root.textContent).toContain("Stopped: this chat was closed while it worked.");
    expect(ui.$('[data-ac="activity"]')?.getAttribute("data-ac-state")).toBe("partial");
    expect(await turnEnds()).toEqual([{ cause: "chat_closed" }]);
    ui.$<HTMLButtonElement>('[aria-label="Retry the failed request"]')?.click();
    await ui.idle();
    expect(ui.root.textContent).toContain("Went on.");
    expect(ui.root.textContent).not.toContain("this chat was closed");
  });

  it("a turn that ignores its stop does not block the next chat", async () => {
    ui = await mountChatView({ turns: [write, replayTextTurn("The new chat answers.")], approve: () => new Promise(() => {}) });
    await ui.send("write a note");
    await settle(50);
    await ui.view.startNewConversation();
    await settle();
    await ui.send("hello");
    await ui.idle();
    expect(ui.root.textContent).toContain("The new chat answers.");
  });
});
