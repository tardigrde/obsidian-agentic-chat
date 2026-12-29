import { describe, expect, it, vi } from "vitest";
import { AssistantBubble } from "../../../src/ui/assistant-bubble";

describe("taking back a waiting bubble", () => {
  it("drops the thought it restored too, as a redraw would not show it", () => {
    const entry = { text: "restored thinking", remove: vi.fn(), append: vi.fn(), settle: vi.fn() };
    const segment = { touch: vi.fn() };
    const bubble = Object.assign(Object.create(AssistantBubble.prototype) as object, {
      flushHandle: null,
      pendingReasoning: "",
      reasoning: { phase: "thinking", entry, segment },
      el: { remove: vi.fn() },
    }) as unknown as AssistantBubble;
    bubble.discard();
    expect(entry.remove).toHaveBeenCalledOnce();
    expect(bubble.reasoningPhase).toBe("dropped");
  });
});
