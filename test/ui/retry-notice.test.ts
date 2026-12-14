import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import type { AgentService } from "../../src/agent/agent-service";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
  document.body.empty();
});

describe("retry notice", () => {
  it("shows the notice of the active tab's service on the running activity line, and drops it", async () => {
    let release = () => {};
    ui = await mountChatView({
      turns: [{ ...replayTextTurn("ok"), hold: true }],
      waitForRelease: () => new Promise<void>((resolve) => (release = resolve)),
    });
    const sent = ui.send("hi");
    await settle();
    // The scripted model skips the retry engine, so drive what the engine calls.
    const service = (ui.view as unknown as { service: AgentService }).service;
    const report = (notice: string | undefined) => (service as unknown as { streamNotices: { setRetry: (value: string | undefined) => void } }).streamNotices.setRetry(notice);
    report("Server error (503), retry 1 of 2");
    expect(ui.$(".agentic-chat-activity-state")?.textContent).toBe("· Server error (503), retry 1 of 2");
    report(undefined);
    expect(ui.$(".agentic-chat-activity-state")?.textContent).toBe("");
    release();
    await sent;
    await ui.idle();
  });
});
