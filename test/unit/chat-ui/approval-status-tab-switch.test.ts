import { describe, expect, it } from "vitest";
import { chatViewHarness } from "../../helpers/chat-view-harness";

/** A status line, and everything else the redraw of a tab touches. */
function view(status: string) {
  const statusEl = { textContent: status, setText: (text: string) => void (statusEl.textContent = text) };
  return {
    statusEl,
    chat: chatViewHarness<{ renderActiveTab(): void }>({
      statusEl,
      sessionActivation: { renderActiveTab: () => {} },
      transcript: { mountApproval: () => {} },
      renderChips: () => {},
      showServiceError: () => {},
    }),
  };
}

describe("the status line on a switch to a tab with no approval card", () => {
  it("drops the other tab's approval wait and keeps any other status", () => {
    const waiting = view("Waiting for your approval");
    waiting.chat.renderActiveTab();
    expect(waiting.statusEl.textContent).toBe("");

    const restored = view("Restored your draft");
    restored.chat.renderActiveTab();
    expect(restored.statusEl.textContent).toBe("Restored your draft");
  });
});
