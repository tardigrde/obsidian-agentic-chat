import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replayTextTurn, replayToolCallTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  document.body.replaceChildren();
});

/** The rule of styles.css that hides what sending an edit removes, as a selector to match against. */
function hiddenByEdit(): string {
  const rule = /^([^\n{}]*\.agentic-chat-user\.is-editing ~ [^{]*)\{\s*display: none;/m.exec(readFileSync("styles.css", "utf8"));
  if (!rule) throw new Error("styles.css has no rule that hides what an edit removes");
  return rule[1].trim();
}

/** A subagent's report starts a turn that asks to write, while the user edits their first message. */
async function askDuringEdit(): Promise<MountedChatView> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const mounted = (ui = await mountChatView({
    waitForRelease: () => gate,
    turns: [
      replayToolCallTurn("dispatch", "subagent", { agent: "explorer", task: "map" }, { caller: "parent" }),
      replayTextTurn("CHILD-REPORT", { caller: "child", hold: true }),
      replayTextTurn("started", { caller: "parent" }),
      replayToolCallTurn("w1", "write", { path: "Out.md", content: "x" }, { caller: "parent" }),
      replayTextTurn("all done", { caller: "parent" }),
    ],
  }));
  await mounted.send("delegate");
  await mounted.idle();
  mounted.$<HTMLElement>('[data-ac="user-message"]')?.click();
  await settle();
  expect(mounted.$(hiddenByEdit())).not.toBeNull();
  release();
  await vi.waitFor(() => expect(mounted.$(".agentic-chat-approval")).not.toBeNull(), { timeout: 4000 });
  return mounted;
}

describe("a turn that a subagent's report starts while a sent message is edited (#784)", () => {
  it("shows its approval card, and hides the part again when the turn ends", async () => {
    const view = await askDuringEdit();
    expect(view.$(".agentic-chat-approval")?.closest(hiddenByEdit())).toBeNull();

    view.$<HTMLButtonElement>('.agentic-chat-approval [data-ac="approval-allow"]')?.click();
    await view.idle();
    await settle();
    expect(view.$(".agentic-chat-user.is-editing")).not.toBeNull();
    expect(view.$(hiddenByEdit())).not.toBeNull();
    // The part is hidden again, so the line that says so is back too.
    expect(view.$('[data-ac="status"]')?.textContent).toContain("Rewind to here: sending removes this reply.");
  });

  it("does not send the edit into that turn as one more message", async () => {
    const view = await askDuringEdit();
    const calls = view.calls();
    for (const press of [view.send, view.queue]) {
      await press("delegate, but only look");
      expect(view.$<HTMLTextAreaElement>('[data-ac="composer-input"]')?.value).toBe("delegate, but only look");
      expect(view.$('[data-ac="status"]')?.textContent).toBe("Wait for the agent to finish, then send your edit.");
      expect(view.$(".agentic-chat-user.is-editing")).not.toBeNull();
    }
    view.$<HTMLButtonElement>('.agentic-chat-approval [data-ac="approval-allow"]')?.click();
    await view.idle();
    // One model call ends the turn; the edit went into none.
    expect(view.calls()).toBe(calls + 1);
    expect(view.$('[data-ac="messages"]')?.textContent).not.toContain("only look");
  });
});
