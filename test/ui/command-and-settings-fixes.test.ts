import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { normalizeHttpsUrl } from "../../src/mcp/oauth/values";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/** Command, window, and sign-in findings after 1.3.0. */

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  document.body.empty();
});

const composer = () => ui!.$<HTMLTextAreaElement>('[data-ac="composer-input"]')!;

async function type(text: string): Promise<void> {
  composer().value = text;
  composer().setSelectionRange(text.length, text.length);
  composer().dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 150));
}

async function press(key: string): Promise<void> {
  composer().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await settle();
}

describe("a slash command while the agent works", () => {
  it("shows the menu, queues the command without an error, and runs it after the turn", async () => {
    let release: () => void = () => undefined;
    ui = await mountChatView({
      turns: [replayTextTurn("answer", { hold: true })],
      waitForRelease: () => new Promise<void>((resolve) => (release = resolve)),
    });
    await ui.send("tell me something");
    await settle();

    await type("/he");
    expect(document.body.textContent).toContain("/help");
    await press("Escape");
    await type("/help ");
    await press("Enter");
    await press("Enter");

    expect(ui.root.textContent).not.toContain("Wait for the agent");
    expect(ui.root.textContent).toContain("Queued. It sends when this turn ends.");

    release();
    await ui.idle();
    await settle();
    expect(composer().value).toBe("");
  });
});

describe("the conversation list when the chat view closes", () => {
  it("closes with it", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("answer")] });
    await ui.send("hello");
    await ui.idle();
    await ui.send("/sessions");
    await settle();
    expect(document.querySelector(".agentic-chat-session-list")).not.toBeNull();

    await ui.close();
    ui = undefined;

    expect(document.querySelector(".agentic-chat-session-list")).toBeNull();
  });
});

describe("MCP sign-in addresses (MCP-2)", () => {
  it("allows plain http on this machine only", () => {
    expect(normalizeHttpsUrl("http://127.0.0.1:8080/mcp").protocol).toBe("http:");
    expect(() => normalizeHttpsUrl("http://example.com/mcp")).toThrow("must use https");
  });
});
