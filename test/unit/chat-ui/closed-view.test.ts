import { describe, expect, it } from "vitest";
import { chatViewHarness } from "../../helpers/chat-view-harness";

type ClosedView = { showServiceError: () => void; renderChips: () => void; syncChrome: () => void; renderActiveTab: () => void };

describe("a chat view that has closed", () => {
  // A command or a queued send that was still running when the plugin reloaded ends here.
  const closed = (): ClosedView => {
    const view = chatViewHarness<ClosedView & { tabs: unknown[] }>({ closed: true });
    view.tabs = [];
    return view;
  };

  it.each(["showServiceError", "renderChips", "syncChrome", "renderActiveTab"] as const)("ignores a late %s", (name) => {
    expect(() => closed()[name]()).not.toThrow();
  });
});
