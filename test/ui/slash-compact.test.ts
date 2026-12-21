import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";
import { seedOpenRouterWindow } from "../support/agent-service-harness";
import { clearPricingCacheForTests } from "../../src/llm/pricing-cache";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";

/** `/compact` keeps its command bubble after the transcript redraw. */

let ui: MountedChatView;

beforeEach(() => seedOpenRouterWindow(DEFAULT_SETTINGS.openrouterModel));
afterEach(async () => {
  await ui?.close();
  clearPricingCacheForTests();
});

describe("/compact", () => {
  it("keeps the command bubble after the transcript redraw", async () => {
    ui = await mountChatView({
      turns: [
        replayTextTurn("first answer"),
        replayTextTurn("second answer"),
        replayTextTurn("summary text"),
      ],
    });
    await ui.send("first question ".repeat(200));
    await ui.idle();
    await ui.send("second question ".repeat(200));
    await ui.idle();

    await ui.send("/compact");
    await settle(30);

    const bubbles = ui.$$(".agentic-chat-user").map((el) => el.textContent ?? "");
    expect(bubbles).toEqual(expect.arrayContaining([expect.stringContaining("/compact")]));
    // The rewrite landed, so the redraw that would have wiped the bubble ran.
    expect(ui.root.textContent).toContain("Compacted.");

    // Full history stays in the window; the one Compact card lives below the
    // command, not in a block at the top of the transcript.
    const order = () =>
      ui.$$(".agentic-chat-user, .agentic-chat-info").map((el) =>
        el.classList.contains("agentic-chat-info") ? "card" : (el.textContent ?? "").trim().split(" ")[0],
      );
    expect(order()).toEqual(["first", "second", "/compact", "card"]);
    const card = ui.$(".agentic-chat-info");
    expect(card?.textContent).toContain("Compacted.");
    expect(card?.textContent).toContain("Summarized earlier conversation");
    expect(card?.textContent).toContain("summary text");

    // A redraw (reopen, tab switch) keeps the card where the compaction ran,
    // before any later turn.
    const redraw = () =>
      (ui.view as unknown as { renderTranscript(messages: unknown[]): void }).renderTranscript([
        ...(ui.view as unknown as { service: { getMessages(): unknown[] } }).service.getMessages(),
        { role: "user", content: [{ type: "text", text: "third question" }], timestamp: Date.now() + 60_000 },
      ]);
    redraw();
    await settle();
    expect(order()).toEqual(["second", "card", "third"]);

    // A user message delivered outside the composer (a steer drained after the
    // rewrite) must still render; the redraw reset the pending local-render slot.
    const transcript = (
      ui.view as unknown as { transcript: { endUserMessage(message: unknown): void } }
    ).transcript;
    transcript.endUserMessage({
      role: "user",
      content: [{ type: "text", text: "delivered outside the composer" }],
      timestamp: Date.now(),
    });
    await settle();
    expect(ui.root.textContent).toContain("delivered outside the composer");
  });
  it("OWN-3: a /compact result does not render in another tab after a tab switch", async () => {
    ui = await mountChatView({ turns: [] });
    const view = ui.view as unknown as {
      service: { compactNow: (instructions?: string) => Promise<{ compacted: boolean; message: string }> };
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    view.service.compactNow = async () => {
      await gate;
      return { compacted: false, message: "Nothing compacted." };
    };

    const run = ui.send("/compact");
    await settle();
    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();
    release();
    await run;
    await settle(30);

    expect(ui.root.textContent).not.toContain("Nothing compacted.");
  });
});

describe("compaction card during a running turn", () => {
  it("does not close the turn in flight when no newer user message exists", async () => {
    ui = await mountChatView({ turns: [] });
    const view = ui.view as unknown as {
      service: { isStreaming(): boolean };
      renderTranscript(messages: unknown[]): void;
    };
    view.service.isStreaming = () => true;

    // A retry after a compaction: the running turn's user message is older than the summary.
    view.renderTranscript([
      { role: "user", content: [{ type: "text", text: "<conversation-summary>\nearlier\n</conversation-summary>" }], timestamp: 100 },
      { role: "user", content: [{ type: "text", text: "kept question" }], timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.md" } }],
        timestamp: 200,
        stopReason: "toolUse",
      },
    ]);
    await settle();

    const transcript = (ui.view as unknown as { transcript: { currentActivity: unknown } }).transcript;
    expect(transcript.currentActivity).not.toBeNull();
    expect(ui.$(".agentic-chat-compaction")).not.toBeNull();
  });
});
