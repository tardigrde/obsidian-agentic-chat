import { describe, expect, it, vi } from "vitest";
import { ChatView } from "../../src/ui/chat-view";

/** A chat view with two tabs; only the mode refresh path runs. */
function viewWith(mode: "safe" | "yolo") {
  const tabs = [{ service: { clearChatGrants: vi.fn() } }, { service: { clearChatGrants: vi.fn() } }];
  const view = Object.assign(Object.create(ChatView.prototype), {
    plugin: { mode },
    tabs,
    syncChrome: () => undefined,
  }) as ChatView;
  return { view, tabs };
}

describe("Allow in this chat and the mode switch (A5)", () => {
  it("a switch to Safe clears the chat grants in every tab, also with no tool call in between", () => {
    const { view, tabs } = viewWith("safe");
    view.refreshModeFromSettings();
    for (const tab of tabs) expect(tab.service.clearChatGrants).toHaveBeenCalledTimes(1);
  });

  it("a switch to YOLO keeps them", () => {
    const { view, tabs } = viewWith("yolo");
    view.refreshModeFromSettings();
    for (const tab of tabs) expect(tab.service.clearChatGrants).not.toHaveBeenCalled();
  });
});
