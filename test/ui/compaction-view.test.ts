import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "obsidian";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";
import { seedOpenRouterWindow } from "../support/agent-service-harness";
import { clearPricingCacheForTests } from "../../src/llm/pricing-cache";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import { renderChatTranscript, type ChatTranscriptView } from "../../src/ui/chat-transcript-refresh";

let ui: MountedChatView | undefined;

beforeEach(() => seedOpenRouterWindow(DEFAULT_SETTINGS.openrouterModel));
afterEach(async () => {
  await ui?.close();
  ui = undefined;
  vi.restoreAllMocks();
  clearPricingCacheForTests();
});

async function twoAnswersWithSummary(summary = "## Goal\n\n- keep **this**") {
  return await mountChatView({
    turns: [
      replayTextTurn("First answer."),
      replayTextTurn("Second answer."),
      replayTextTurn(summary),
      replayTextTurn("Edited answer."),
    ],
  });
}

describe("compaction view (CMD-13, C1-C5)", () => {
  it("keeps the full history, card, cut line, and Markdown summary after /compact and after reload", async () => {
    vi.spyOn(MarkdownRenderer, "render");
    ui = await twoAnswersWithSummary();
    const send = async (text: string) => {
      await ui!.send(text);
      await ui!.idle();
    };
    await send(`alpha question ${"plan detail ".repeat(60)}`);
    await send(`bravo question ${"plan detail ".repeat(60)}`);

    await ui.send("/compact");
    await settle(30);

    const inRoot = <T extends Element = HTMLElement>(selector: string) =>
      Array.from(ui!.root.querySelectorAll<T>(selector));
    const users = () => inRoot(".agentic-chat-user").map((el) => (el.textContent ?? "").trim().split(/\s/)[0]);
    expect(users()).toEqual(["alpha", "bravo", "/compact"]);
    const order = () =>
      inRoot(".agentic-chat-user, .agentic-chat-compaction").map((el) =>
        el.classList.contains("agentic-chat-compaction") ? "card" : (el.textContent ?? "").trim().split(/\s/)[0],
      );
    expect(order()).toEqual(["alpha", "bravo", "/compact", "card"]);

    const cut = inRoot(".agentic-chat-context-cut")[0];
    expect(cut?.textContent).toBe("Earlier turns are summarized for the model");
    expect(inRoot(".agentic-chat-compaction")[0]?.textContent).toContain("Compacted.");
    expect(inRoot(".agentic-chat-compaction")[0]?.textContent).toContain("Summarized earlier conversation");
    const summaryBody = inRoot(".agentic-chat-compaction-summary-body")[0];
    expect(summaryBody?.classList.contains("markdown-rendered")).toBe(true);
    expect(vi.mocked(MarkdownRenderer.render).mock.calls.some((call) => String(call[1]).includes("## Goal"))).toBe(true);

    // The model context is the summary plus the kept turn; the window keeps all.
    const service = (ui.view as unknown as { service: { getMessages(): unknown[]; getChatMessages(): unknown[] } }).service;
    expect(JSON.stringify(service.getMessages())).not.toContain("alpha question");
    expect(JSON.stringify(service.getChatMessages())).toContain("alpha question");

    const adapter = ui.adapter;
    await ui.close();
    ui = await mountChatView({ adapter, turns: [] });
    await settle(30);

    expect(users()).toEqual(["alpha", "bravo"]);
    expect(inRoot(".agentic-chat-context-cut")[0]?.textContent).toBe("Earlier turns are summarized for the model");
    expect(inRoot(".agentic-chat-compaction")[0]?.textContent).toContain("Summarized earlier conversation");
    expect(inRoot(".agentic-chat-compaction")[0]?.textContent).toContain("## Goal");
  });

  it("branches from a message above the cut line when it is edited", async () => {
    ui = await twoAnswersWithSummary();
    for (const text of [`alpha question ${"plan detail ".repeat(60)}`, `bravo question ${"plan detail ".repeat(60)}`]) {
      await ui.send(text);
      await ui.idle();
    }
    await ui.send("/compact");
    await settle(30);
    expect(ui.$(".agentic-chat-context-cut")).not.toBeNull();

    // Click the first question (above the cut) to edit it: the branch starts
    // from that entry, so the compaction no longer applies.
    const firstBubble = ui.root.querySelector<HTMLElement>(".agentic-chat-user");
    firstBubble?.click();
    await settle();
    const input = ui.root.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]');
    expect(input?.value).toContain("alpha question");
    await ui.send("alpha edited");
    await ui.idle();
    await settle(20);

    expect(ui.root.textContent).toContain("Edited answer.");
    expect(ui.root.textContent).not.toContain("Second answer.");
    expect(ui.root.querySelector(".agentic-chat-context-cut")).toBeNull();
    const messages = (ui.view as unknown as { service: { getMessages(): unknown[]; getChatMessages(): unknown[] } }).service;
    expect(JSON.stringify(messages.getMessages())).toContain("alpha edited");
    expect(JSON.stringify(messages.getMessages())).not.toContain("bravo question");
    expect(messages.getChatMessages()).toHaveLength(messages.getMessages().length);
  });

  it("keeps copy, cost lines, and Ask again on bubbles above and below the cut", async () => {
    ui = await mountChatView({
      turns: [
        replayTextTurn("First answer.", { usage: { totalTokens: 12, cost: { total: 0.001 } } }),
        replayTextTurn("Second answer."),
        replayTextTurn("Short summary."),
      ],
    });
    for (const text of [`alpha question ${"plan detail ".repeat(60)}`, `bravo question ${"plan detail ".repeat(60)}`]) {
      await ui.send(text);
      await ui.idle();
    }
    await ui.send("/compact");
    await settle(30);
    const assistants = Array.from(ui.root.querySelectorAll<HTMLElement>(".agentic-chat-assistant"));
    expect(assistants).toHaveLength(2);
    expect(assistants[0]?.textContent).toContain("$0.0010");
    expect(assistants[0]?.querySelector('[aria-label="Copy response"]')).not.toBeNull();
    expect(assistants[1]?.querySelector('[aria-label="Ask again"]')).not.toBeNull();
  });

  it("Ask again on the kept turn after compaction keeps working", async () => {
    ui = await mountChatView({
      turns: [
        replayTextTurn("First answer."),
        replayTextTurn("Second answer."),
        replayTextTurn("Short summary."),
        replayTextTurn("Second re-asked."),
      ],
    });
    for (const text of [`alpha question ${"plan detail ".repeat(60)}`, `bravo question ${"plan detail ".repeat(60)}`]) {
      await ui.send(text);
      await ui.idle();
    }
    await ui.send("/compact");
    await settle(30);
    const retry = ui.root.querySelectorAll<HTMLButtonElement>('[aria-label="Ask again"]');
    expect(retry.length).toBeGreaterThan(0);
    retry[retry.length - 1]?.click();
    await ui.idle();
    await settle(20);

    expect(ui.root.textContent).toContain("Second re-asked.");
    expect(ui.root.textContent).toContain("First answer.");
    expect(ui.root.querySelector(".agentic-chat-context-cut")).not.toBeNull();
  });

  it("editing the newest turn after /compact keeps the summary, and no turn shows twice", async () => {
    ui = await twoAnswersWithSummary("Short summary.");
    for (const text of [`alpha question ${"plan detail ".repeat(60)}`, `bravo question ${"plan detail ".repeat(60)}`]) {
      await ui.send(text);
      await ui.idle();
    }
    await ui.send("/compact");
    await settle(30);

    const bubbles = Array.from(ui.root.querySelectorAll<HTMLElement>(".agentic-chat-user"));
    bubbles.find((el) => el.textContent?.startsWith("bravo"))?.click();
    await settle();
    await ui.send("bravo edited");
    await ui.idle();
    await settle(20);

    const users = Array.from(ui.root.querySelectorAll(".agentic-chat-user")).map((el) => (el.textContent ?? "").trim().split(/\s/)[0]);
    expect(users).toEqual(["alpha", "bravo"]);
    expect(ui.root.querySelector(".agentic-chat-context-cut")).not.toBeNull();
    expect(ui.root.querySelectorAll(".agentic-chat-compaction")).toHaveLength(1);
    const service = (ui.view as unknown as { service: { getMessages(): unknown[] } }).service;
    expect(JSON.stringify(service.getMessages())).toContain("Short summary.");
    expect(JSON.stringify(service.getMessages())).toContain("bravo edited");
    expect(JSON.stringify(service.getMessages())).not.toContain("alpha question");
  });

  it("/export after /compact writes the whole chat, not the model context", async () => {
    ui = await twoAnswersWithSummary("Short summary.");
    for (const text of [`alpha question ${"plan detail ".repeat(60)}`, `bravo question ${"plan detail ".repeat(60)}`]) {
      await ui.send(text);
      await ui.idle();
    }
    await ui.send("/compact");
    await settle(30);

    await ui.send("/export");
    await settle(30);

    const file = ui.app.vault.getFiles().find((entry) => entry.path.endsWith(".md"));
    const exported = file ? await ui.app.vault.read(file) : "";
    expect(exported).toContain("alpha question");
    expect(exported).toContain("bravo question");
  });

  it("a redraw while a turn streams keeps the text and the reasoning in flight", async () => {
    ui = await twoAnswersWithSummary();
    const view = ui.view as unknown as ChatTranscriptView & {
      service: { isStreaming(): boolean };
      transcript: { beginRun(): void; beginAssistantMessage(): void; applyStreamDelta(event: unknown): void };
    };
    view.service.isStreaming = () => true;
    view.transcript.beginRun();
    view.transcript.beginAssistantMessage();
    view.transcript.applyStreamDelta({ type: "thinking_delta", delta: "PARTIAL-REASONING" });
    view.transcript.applyStreamDelta({ type: "text_delta", delta: "PARTIAL-ANSWER" });
    await settle();

    renderChatTranscript(view);
    await settle();

    expect(ui.root.textContent).toContain("PARTIAL-ANSWER");
    expect(ui.root.textContent).toContain("PARTIAL-REASONING");
  });

  it("saves the no-gain card across redraw and reload", async () => {
    ui = await mountChatView({
      turns: [
        replayTextTurn("First answer."),
        replayTextTurn("Second answer."),
        replayTextTurn(`## Goal\n- ${"detail ".repeat(1_000)}`),
      ],
    });
    await ui.send("alpha question");
    await ui.idle();
    await ui.send("bravo question");
    await ui.idle();
    await ui.send("/compact");
    await settle(40);

    const notice = () => ui!.root.querySelector(".agentic-chat-compaction-notice")?.textContent ?? "";
    expect(notice()).toContain("Compaction skipped");
    expect(notice()).toContain("estimated tokens");
    expect(notice()).toContain("Try cost $");

    const adapter = ui.adapter;
    await ui.close();
    ui = await mountChatView({ adapter, turns: [] });
    await settle(30);
    expect(notice()).toContain("Compaction skipped");
    expect(notice()).toContain("Try cost $");
  });

  it("shows Stop while a manual /compact runs, stops it, and leaves the model context unchanged", async () => {
    ui = await mountChatView({
      turns: [
        replayTextTurn("First answer."),
        replayTextTurn("Second answer."),
        replayTextTurn("never arrives", { hold: true }),
        replayTextTurn("After stop."),
      ],
      waitForRelease: () => new Promise<void>(() => {}),
    });
    await ui.send(`alpha question ${"plan detail ".repeat(60)}`);
    await ui.idle();
    await ui.send(`bravo question ${"plan detail ".repeat(60)}`);
    await ui.idle();
    const modelBefore = JSON.stringify((ui.view as unknown as { service: { getMessages(): unknown[] } }).service.getMessages());

    await ui.send("/compact");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await settle(2);
      if (ui.$('[data-ac="stop"]')?.style.display !== "none") break;
    }
    expect(ui.$('[data-ac="stop"]')?.style.display).not.toBe("none");
    expect(ui.$('[data-ac="send"]')?.style.display).toBe("none");
    ui.$<HTMLButtonElement>('[data-ac="stop"]')?.click();
    await settle(40);

    const notice = ui.$(".agentic-chat-compaction-notice")?.textContent ?? "";
    expect(notice).toBe("Compaction stopped. Nothing changed. Cost $0.00.");
    const service = (ui.view as unknown as { service: { getMessages(): unknown[]; isTurnInFlight(): boolean } }).service;
    expect(JSON.stringify(service.getMessages())).toBe(modelBefore);
    expect(service.isTurnInFlight()).toBe(false);
    expect(ui.$('[data-ac="send"]')?.style.display).not.toBe("none");
  });
});
