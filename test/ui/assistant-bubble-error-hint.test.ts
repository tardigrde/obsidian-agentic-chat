import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityLine } from "../../src/ui/activity-line";
import { AssistantBubble } from "../../src/ui/assistant-bubble";

/** C-failure-paths-7: a provider error also says what the user can do (chaos rg4 2026-12-19). */

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function hintFor(message: string): string | undefined {
  const parent = document.createElement("div");
  const bubble = new AssistantBubble(parent, new ActivityLine(parent, { live: false }));
  bubble.showError(message);
  const hint = parent.querySelector(".agentic-chat-error-hint")?.textContent ?? undefined;
  bubble.dispose();
  return hint;
}

describe("provider error guidance", () => {
  it("names the next step for each kind of provider failure", () => {
    expect(hintFor("openai-compatible API error (401): Invalid API key")).toMatch(/API key.*Settings → Models/);
    expect(hintFor("401: injected by the chaos harness")).toMatch(/API key/);
    expect(hintFor("openai-compatible API error (404): No such model")).toMatch(/model name.*base URL/);
    expect(hintFor("429: injected by the chaos harness")).toMatch(/Wait.*retry/i);
    expect(hintFor("503: injected by the chaos harness")).toMatch(/provider has a problem/);
    expect(hintFor("Connection error.: Network request failed: net::ERR_EMPTY_RESPONSE")).toMatch(/network connection.*base URL/);
  });

  it("adds nothing to an error that is not a provider failure", () => {
    expect(hintFor("The model stream timed out after 90 s.")).toBeUndefined();
    expect(hintFor("Tool failed after 500 ms")).toBeUndefined();
  });
});
