import { afterEach, describe, expect, it, vi } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { AgentRuntimeResourceState } from "../../src/agent/runtime-resource-state";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/** What a press shows at once, while slower work (a new session, MCP discovery) still runs. */

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** Hold the resource reload of the next turns (it connects to the MCP servers). */
function holdReload(): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const reload = AgentRuntimeResourceState.prototype.reload;
  vi.spyOn(AgentRuntimeResourceState.prototype, "reload").mockImplementation(async function (this: AgentRuntimeResourceState, signal) {
    await held;
    return reload.call(this, signal);
  });
  return release;
}

const bubbles = () => ui!.$$('[data-ac="user-message"]').map((el) => el.textContent ?? "");

describe("a press shows at once", () => {
  it("shows the sent message while the turn still prepares, and once after", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("answer")] });
    const release = holdReload();
    await ui.queue("hello there");
    await settle();
    expect(bubbles()).toEqual([expect.stringContaining("hello there")]);
    release();
    await ui.idle();
    expect(bubbles()).toEqual([expect.stringContaining("hello there")]);
  });

  it("takes the message away again on Stop while the turn still prepares", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("answer")] });
    holdReload();
    await ui.queue("never sent");
    await settle();
    ui.$<HTMLElement>('[data-ac="stop"]')?.click();
    await settle();
    expect(bubbles()).toEqual([]);
  });

  it("keeps the preparing message after a switch to another tab and back", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("answer")] });
    holdReload();
    await ui.queue("hello there");
    await settle();
    ui.$<HTMLElement>('[aria-label="New tab"]')?.click();
    await settle();
    expect(bubbles()).toEqual([]);
    ui.$$<HTMLElement>('[data-ac="tab"]')[0]?.click();
    await settle();
    expect(bubbles()).toEqual([expect.stringContaining("hello there")]);
  });

  it("shows the new tab while its conversation is still being made", async () => {
    ui = await mountChatView();
    const { AgentService } = await import("../../src/agent/agent-service");
    vi.spyOn(AgentService.prototype, "newSession").mockReturnValue(new Promise(() => {}));
    ui.$('[aria-label="New tab"]')?.click();
    await settle();
    expect(ui.$$('[data-ac="tab"]')).toHaveLength(2);
  });
});
