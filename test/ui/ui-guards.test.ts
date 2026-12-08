import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, Component } from "obsidian";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { ApprovalCard } from "../../src/ui/approval-card";
import { TranscriptView, type TranscriptViewHost } from "../../src/ui/transcript-view";
import { fakeApp, mountChatView, seedFile, settle, type MountedChatView } from "./support/mount-chat-view";

/**
 * Guards for UI rules that a user relies on without seeing them: a keystroke
 * must not allow a vault change, an edit must not follow the user into a new
 * tab, a removed chip must be the one removed. Each test fails on one
 * sabotage of the corpus (`test/sabotage/ui.json`); the id is in the title.
 */

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  document.body.empty();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("approval card focus (UI-approval-focus-steal)", () => {
  const request = { toolName: "write", label: "write", args: { path: "Notes/a.md", content: "x" } } as never;

  it("does not take focus while the user types in the composer, so the next Enter cannot allow the change", () => {
    const card = new ApprovalCard({ app: fakeApp().app, request });
    document.body.appendChild(card.el);
    card.focus(true);
    expect(document.activeElement).not.toBe(card.el);
    card.focus(false);
    expect(document.activeElement).toBe(card.el);
    card.stop();
  });
});

function transcriptHost(): TranscriptViewHost {
  return {
    app: { workspace: {}, vault: {} } as unknown as App,
    component: {} as Component,
    renderEmptyState: vi.fn(),
    beginEdit: vi.fn(),
    retryLast: vi.fn(),
    abortSubagentChild: vi.fn(),
  };
}

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

type TranscriptInternals = {
  approvalOutcomes: Map<string, unknown>;
  autoScrollPinned: boolean;
  messagesEl: HTMLElement;
};

function transcript(): { view: TranscriptView; inner: TranscriptInternals } {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  const view = new TranscriptView(document.body.createDiv(), transcriptHost());
  return { view, inner: view as unknown as TranscriptInternals };
}

describe("transcript view", () => {
  it("a call id recorded again moves to the newest place, so the 200-record cap evicts the oldest (UI-transcript-approval-reorder)", () => {
    const { view, inner } = transcript();
    const outcome = { outcome: "allowed" } as never;
    view.recordApprovalOutcome("again", outcome);
    for (let index = 0; index < 199; index += 1) view.recordApprovalOutcome(`call-${index}`, outcome);
    view.recordApprovalOutcome("again", outcome);
    view.recordApprovalOutcome("one-more", outcome);
    expect(inner.approvalOutcomes.size).toBe(200);
    expect(inner.approvalOutcomes.has("again")).toBe(true);
    expect(inner.approvalOutcomes.has("call-0")).toBe(false);
  });

  it("a later plain scroll request does not turn a pending forced scroll into a follow (UI-transcript-scroll-downgrade)", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const { view, inner } = transcript();
    Object.defineProperty(inner.messagesEl, "scrollHeight", { configurable: true, value: 900 });
    inner.autoScrollPinned = true;

    view.scrollToBottom({ force: true }); // a new approval card must be in view
    view.scrollToBottom(); // a streaming delta asks for a plain follow
    inner.autoScrollPinned = false; // the user scrolled up before the frame ran
    frames.splice(0).forEach((frame) => frame(0));

    expect(inner.messagesEl.scrollTop).toBe(900);
  });
});

describe("composer chips (UI-composer-chip-remove-inverted)", () => {
  it("clicking the x on a chip removes that attachment and keeps the others", async () => {
    ui = await mountChatView();
    await seedFile(ui.app, "Notes/One.md", "one");
    await seedFile(ui.app, "Notes/Two.md", "two");
    ui.view.attachVaultEntryFromMenu(ui.app.vault.getFileByPath("Notes/One.md") as never);
    ui.view.attachVaultEntryFromMenu(ui.app.vault.getFileByPath("Notes/Two.md") as never);
    await settle();
    const labels = () => ui!.$$(".agentic-chat-chip:not(.is-pending):not(.is-private) .agentic-chat-chip-label").map((el) => el.textContent);
    expect(labels()).toEqual(["Notes/One.md", "Notes/Two.md"]);

    ui.$<HTMLElement>(".agentic-chat-chip .agentic-chat-chip-remove")?.click();
    await settle();

    expect(labels()).toEqual(["Notes/Two.md"]);
  });
});

describe("tabs (UI-tabs-add-keeps-edit)", () => {
  it("opening a new tab ends an edit in progress, so the first message there cannot rewrite the old tab's turn", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("first answer")] });
    await ui.send("first prompt");
    await ui.idle();
    const bubble = ui.$('[data-ac="user-message"]') as HTMLElement;
    (ui.view as unknown as { beginEdit: (index: number, text: string, el: HTMLElement) => void }).beginEdit(0, "first prompt", bubble);
    const composer = (ui.view as unknown as { composer: { isEditing: boolean } }).composer;
    expect(composer.isEditing).toBe(true);

    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    // At once, not after the new session loads: a later reset must not hide the bug.
    expect(composer.isEditing).toBe(false);
    await settle();
    expect(ui.$<HTMLTextAreaElement>('[data-ac="composer-input"]')?.value).toBe("");
  });
});
