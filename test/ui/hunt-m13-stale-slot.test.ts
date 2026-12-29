import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, Component } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { TranscriptView, type TranscriptViewHost } from "../../src/ui/transcript-view";
import { runSkill } from "../../src/ui/slash/agents";
import type { SlashContext } from "../../src/ui/slash/context";

class NoopResizeObserver {
  constructor(_callback: ResizeObserverCallback) {}
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("M13 failed slash leaves a stale slot; next steered bubble vanishes", () => {
  it("A01-M13: a failed /skill does not swallow the next user message_end", async () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const el = document.createElement("div");
    const host: TranscriptViewHost = {
      app: { workspace: {}, vault: {} } as unknown as App,
      component: {} as Component,
      renderEmptyState: vi.fn(),
      beginEdit: vi.fn(),
      retryLast: vi.fn(),
      abortSubagentChild: vi.fn(),
    };
    const view = new TranscriptView(el, host);
    const ctx = {
      clearEmptyState: vi.fn(),
      renderOutgoingUserMessage: (text: string, attachments: never[], images?: unknown, pending?: boolean) =>
        view.renderOutgoingUserMessage(text, attachments, images as never, pending),
      renderInfoMessage: vi.fn(),
      showServiceError: vi.fn(),
      service: {
        initialize: async () => {},
        getSkills: () => [{ name: "Review", description: "Review code" }],
        // Error plan (unknown skill): sets the service error, sends no prompt,
        // so no user message_end ever arrives for the bubble above.
        invokeSkill: vi.fn(async () => {}),
      },
    } as unknown as SlashContext;

    await runSkill(ctx, "nope", "");

    const steered = {
      role: "user",
      content: [{ type: "text", text: "STEERED-TEXT" }],
      timestamp: 1,
    } as unknown as AgentMessage;
    view.endUserMessage(steered);

    expect(el.textContent).toContain("STEERED-TEXT");
  });
});
