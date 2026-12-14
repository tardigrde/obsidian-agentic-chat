import { describe, expect, it, vi } from "vitest";
import { isPinnedToBottom, ScrollPin } from "../../../src/ui/scroll-pinning";

describe("isPinnedToBottom", () => {
  it("treats non-scrollable content as pinned", () => {
    expect(isPinnedToBottom({ scrollHeight: 100, clientHeight: 120, scrollTop: 0 })).toBe(true);
  });

  it("is pinned when close to the bottom threshold", () => {
    expect(isPinnedToBottom({ scrollHeight: 1_000, clientHeight: 400, scrollTop: 570 })).toBe(true);
  });

  it("is not pinned once the user has scrolled away from the bottom", () => {
    expect(isPinnedToBottom({ scrollHeight: 1_000, clientHeight: 400, scrollTop: 100 })).toBe(false);
  });

  it("uses a caller-provided threshold", () => {
    const metrics = { scrollHeight: 1_000, clientHeight: 400, scrollTop: 550 };
    expect(isPinnedToBottom(metrics, 40)).toBe(false);
    expect(isPinnedToBottom(metrics, 60)).toBe(true);
  });
});

describe("ScrollPin", () => {
  it("keeps a forced scroll when a plain one is asked for in the same frame", () => {
    const frames: Array<() => void> = [];
    vi.stubGlobal("window", { requestAnimationFrame: (run: () => void) => frames.push(run), setTimeout: () => 1, clearTimeout: () => {} });
    const el = { scrollHeight: 1_000, clientHeight: 100, scrollTop: 0 };
    const pin = new ScrollPin(el as unknown as HTMLElement);
    pin.scrollToBottom({ force: true });
    pin.scrollToBottom();
    pin.markUserScrollIntent();
    pin.update(); // the reader scrolls up before the frame runs
    frames.forEach((run) => run());

    expect(el.scrollTop).toBe(1_000);
    vi.unstubAllGlobals();
  });
});
