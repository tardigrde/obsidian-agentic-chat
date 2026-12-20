import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { renderUserBubble } from "../../src/ui/user-message";

describe("user message editing", () => {
  it("does not start editing when a replayed image thumbnail is clicked", () => {
    const parent = document.createElement("div");
    const beginEdit = vi.fn();
    renderUserBubble(
      parent,
      { app: { vault: {} } as unknown as App, beginEdit },
      {
        text: "look at this",
        attachments: [],
        editIndex: 0,
        historyImages: [{ data: "aGVsbG8=", mimeType: "image/png" }],
      },
    );

    const img = parent.querySelector(".agentic-chat-user-images img");
    expect(img).not.toBeNull();
    img!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(beginEdit).not.toHaveBeenCalled();

    // The rest of the bubble still edits.
    parent.querySelector(".agentic-chat-user-text")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(beginEdit).toHaveBeenCalledWith(0, "look at this", expect.any(HTMLElement));
  });
});
