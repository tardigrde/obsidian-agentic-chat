import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, Component } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { TranscriptView, type TranscriptViewHost } from "../../src/ui/transcript-view";

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function host(overrides: Partial<TranscriptViewHost> = {}): TranscriptViewHost {
  return {
    app: { workspace: {}, vault: { getAbstractFileByPath: () => null } } as unknown as App,
    component: {} as Component,
    renderEmptyState: vi.fn(),
    beginEdit: vi.fn(),
    retryLast: vi.fn(),
    abortSubagentChild: vi.fn(),
    ...overrides,
  };
}

function message(role: string, content: unknown, extra: Record<string, unknown> = {}): AgentMessage {
  return { role, content, timestamp: 1, ...extra } as unknown as AgentMessage;
}

function stubs(): void {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("P3 transcript fixes", () => {
  it("A02-M11: an older error has no Retry button, and the failed turn's Retry carries its message id", async () => {
    stubs();
    const el = document.createElement("div");
    const retryLast = vi.fn();
    const view = new TranscriptView(el, host({ retryLast }));
    const messages: AgentMessage[] = [
      message("user", [{ type: "text", text: "first" }]),
      message("assistant", [], { errorMessage: "boom", stopReason: "error" }),
      message("user", [{ type: "text", text: "second" }], { timestamp: 2 }),
      message("assistant", [{ type: "text", text: "ok" }], { timestamp: 3 }),
    ];
    view.renderTranscript(messages);
    await Promise.resolve();
    expect(el.querySelectorAll(".agentic-chat-error-retry")).toHaveLength(0);

    const fresh = document.createElement("div");
    const last = new TranscriptView(fresh, host({ retryLast }));
    last.renderTranscript([
      message("user", [{ type: "text", text: "only" }]),
      message("assistant", [], { errorMessage: "failed", stopReason: "error" }),
    ]);
    await Promise.resolve();
    const retry = fresh.querySelector<HTMLButtonElement>(".agentic-chat-error-retry");
    expect(retry).not.toBeNull();
    retry?.click();
    expect(retryLast).toHaveBeenCalledWith(1);
    view.dispose();
    last.dispose();
  });

  it("A02-M15: a freshly loaded transcript opens at the bottom after scrolling up in another", () => {
    stubs();
    const el = document.createElement("div");
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: 1_000 });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 400 });
    const view = new TranscriptView(el, host());
    try {
      view.renderTranscript([message("assistant", [{ type: "text", text: "first answer" }])]);
      expect(el.scrollTop).toBe(1_000);
      el.scrollTop = 0;
      view.markUserScrollIntent();
      view.updateScrollPinning();
      view.renderTranscript([message("assistant", [{ type: "text", text: "second answer" }])]);
      expect(el.textContent).toContain("second answer");
      expect(el.scrollTop).toBe(1_000);
    } finally {
      view.dispose();
    }
  });

  it("A02-M16: reasoning streamed before a mid-turn redraw stays in the Thought", () => {
    stubs();
    const el = document.createElement("div");
    const view = new TranscriptView(el, host({ isStreaming: () => true }));
    view.beginRun();
    view.beginAssistantMessage();
    view.applyStreamDelta({ type: "thinking_delta", delta: "PRE-SWITCH-REASONING " });
    view.renderTranscript([message("user", [{ type: "text", text: "tell me a story" }])]);
    view.applyStreamDelta({ type: "thinking_delta", delta: "POST-SWITCH-REASONING" });
    const thought = el.querySelector(".agentic-chat-thought")?.textContent ?? "";
    expect(thought).toContain("PRE-SWITCH-REASONING");
    expect(thought).toContain("POST-SWITCH-REASONING");
    view.dispose();
  });

  it("A02-M17: activity clocks keep running after a mid-turn redraw", () => {
    stubs();
    const el = document.createElement("div");
    const view = new TranscriptView(el, host({ isStreaming: () => true }));
    const sentAt = Date.now() - 12_000;
    view.renderTranscript([
      message("user", [{ type: "text", text: "go" }], { timestamp: sentAt }),
      message("assistant", [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md" } }], { timestamp: sentAt + 1 }),
    ]);
    const time = el.querySelector(".agentic-chat-activity-time")?.textContent ?? "";
    expect(time).toMatch(/^\d+s$/);
    expect(Number.parseInt(time, 10)).toBeGreaterThanOrEqual(10);
    view.dispose();
  });
});
