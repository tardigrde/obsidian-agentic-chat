import { describe, expect, it, vi } from "vitest";
import { ChatView } from "../../../src/ui/chat-view";

function harness(mode: "safe" | "yolo", options: { tabInFlight?: boolean } = {}) {
  const modeToggleEl = { toggleClass: vi.fn(), setAttr: vi.fn() };
  const view = Object.assign(Object.create(ChatView.prototype), {
    modeToggleEl,
    plugin: {
      mode,
      settings: { experiments: {} },
      isAnyViewStreaming: () => false,
      isAnyViewInFlight: () => false,
    },
    isAnyTabStreaming: () => false,
    isAnyTabInFlight: () => options.tabInFlight ?? false,
    chatTabsOwner: {
      isAnyTabStreaming: () => false,
      isAnyTabInFlight: () => options.tabInFlight ?? false,
    },
  }) as unknown as { syncControls: () => void };
  return { view, modeToggleEl };
}

describe("ChatView permission toggle", () => {
  it("names the safe mode for screen readers", () => {
    const { view, modeToggleEl } = harness("safe");

    view.syncControls();

    expect(modeToggleEl.setAttr).toHaveBeenCalledWith("aria-label", "Permission mode: Safe");
    expect(modeToggleEl.setAttr).toHaveBeenCalledWith("aria-checked", "false");
  });

  it("names the YOLO mode for screen readers", () => {
    const { view, modeToggleEl } = harness("yolo");

    view.syncControls();

    expect(modeToggleEl.setAttr).toHaveBeenCalledWith("aria-label", "Permission mode: YOLO");
    expect(modeToggleEl.setAttr).toHaveBeenCalledWith("aria-checked", "true");
  });

  it("disables the toggle while a tab has a turn in flight before streaming (A05-M1)", () => {
    const { view, modeToggleEl } = harness("safe", { tabInFlight: true });

    view.syncControls();

    expect(modeToggleEl.toggleClass).toHaveBeenCalledWith("is-disabled", true);
  });
});
