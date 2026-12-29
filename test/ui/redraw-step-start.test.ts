import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, Component } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { TranscriptView, type TranscriptViewHost } from "../../src/ui/transcript-view";

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** A chat drawn again while its turn runs: `ids` are the calls of the reply, none answered yet. */
function redrawn(ids: string[]): TranscriptView {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  const host = {
    app: { workspace: {}, vault: {} } as unknown as App,
    component: {} as Component,
    renderEmptyState: vi.fn(),
    beginEdit: vi.fn(),
    retryLast: vi.fn(),
    abortSubagentChild: vi.fn(),
    isStreaming: () => true,
  } as unknown as TranscriptViewHost;
  const transcript = new TranscriptView(document.body.createDiv(), host);
  const content = ids.map((id) => ({ type: "toolCall", id, name: "write", arguments: {} }));
  transcript.renderTranscript([
    { role: "user", content: [{ type: "text", text: "write" }], timestamp: 1 },
    { role: "assistant", content, stopReason: "toolUse", timestamp: 1 },
  ] as unknown as AgentMessage[]);
  return transcript;
}

const rows = (transcript: TranscriptView) => transcript.messagesEl.querySelectorAll(".agentic-chat-step").length;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.empty();
});

describe("a call that starts after a redraw already drew its row", () => {
  it("adds no second row", () => {
    const transcript = redrawn(["call_1", "call_2"]);
    transcript.startStep("call_2", "write", "{}");
    expect(rows(transcript)).toBe(2);
  });

  it("keeps a row for each call when two share an id", () => {
    const transcript = redrawn(["call_1"]);
    transcript.startStep("call_1", "write", "{}"); // the drawn row's own start
    transcript.startStep("call_1", "write", "{}");
    expect(rows(transcript)).toBe(2);
  });

  it("adds the row of a later call that uses a settled call's id", () => {
    const transcript = redrawn(["call_1"]);
    transcript.activity!.endStep("call_1", "ok", false);
    transcript.startStep("call_1", "write", "{}");
    expect(rows(transcript)).toBe(2);
  });
});
