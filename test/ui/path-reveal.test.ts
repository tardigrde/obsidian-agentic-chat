import { afterEach, describe, expect, it, vi } from "vitest";
import { FULL_TEXT_LONG_PRESS_MS, wireFullTextReveal } from "../../src/ui/path-reveal";

describe("touch full-text reveal", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("shows the full text after a touch long-press and swallows the click", () => {
    vi.useFakeTimers();
    const target = document.createElement("button");
    target.textContent = "Plan";
    document.body.appendChild(target);
    const clicked = vi.fn();
    wireFullTextReveal(target, "Personal/Plan.md");
    target.addEventListener("click", clicked);

    const down = new MouseEvent("pointerdown", { bubbles: true, clientX: 4, clientY: 4 });
    Object.defineProperty(down, "pointerType", { value: "touch" });
    target.dispatchEvent(down);
    vi.advanceTimersByTime(FULL_TEXT_LONG_PRESS_MS);

    const reveal = document.querySelector<HTMLElement>('[data-ac="path-reveal"]');
    expect(reveal?.style.display).not.toBe("none");
    expect(reveal?.textContent).toBe("Personal/Plan.md");

    target.click();
    expect(clicked).not.toHaveBeenCalled();
  });

  it("cancels the long-press when the finger moves", () => {
    vi.useFakeTimers();
    const target = document.createElement("span");
    document.body.appendChild(target);
    wireFullTextReveal(target, "Notes/Plan.md");
    const down = new MouseEvent("pointerdown", { bubbles: true, clientX: 4, clientY: 4 });
    Object.defineProperty(down, "pointerType", { value: "touch" });
    target.dispatchEvent(down);
    const move = new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 40 });
    Object.defineProperty(move, "pointerType", { value: "touch" });
    target.dispatchEvent(move);
    vi.advanceTimersByTime(FULL_TEXT_LONG_PRESS_MS);
    const reveal = document.querySelector<HTMLElement>('[data-ac="path-reveal"]');
    expect(reveal?.style.display ?? "none").toBe("none");
  });
});
