import { afterEach, describe, expect, it, vi } from "vitest";
import { FULL_TEXT_LONG_PRESS_MS, wireFullTextReveal } from "../../src/ui/path-reveal";
import { ActivityLine } from "../../src/ui/activity-line";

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

describe("activity line path reveal", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("reveals a linked path on tap and does not open the note", () => {
    const opened: string[] = [];
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const line = new ActivityLine(parent, { live: false, onOpenNote: (path) => opened.push(path) });
    line.startStep("1", "read", '{"path":"Notes/Plan.md"}');
    const arg = parent.querySelector<HTMLElement>(".agentic-chat-step-arg");
    expect(arg).not.toBeNull();
    const full = arg?.getAttribute("title") ?? "";
    arg?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(opened).toEqual([]);
    const reveal = document.querySelector<HTMLElement>('[data-ac="path-reveal"]');
    expect(reveal?.style.display).not.toBe("none");
    expect(reveal?.textContent).toBe(full);
  });

  it("opens a linked path on a mouse click instead of revealing it", () => {
    const opened: string[] = [];
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const line = new ActivityLine(parent, { live: false, onOpenNote: (path) => opened.push(path) });
    line.startStep("1", "read", '{"path":"Notes/Plan.md"}');
    const arg = parent.querySelector<HTMLElement>(".agentic-chat-step-arg");
    const down = new MouseEvent("pointerdown", { bubbles: true });
    Object.defineProperty(down, "pointerType", { value: "mouse" });
    arg?.dispatchEvent(down);
    arg?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(opened).toEqual(["Notes/Plan.md"]);
  });

  it("lets a tap on a plain argument expand the row too", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const line = new ActivityLine(parent, { live: false });
    line.startStep("1", "web_search", '{"query":"long search argument that needs revealing"}');
    const arg = parent.querySelector<HTMLElement>(".agentic-chat-step-arg");
    const head = parent.querySelector<HTMLElement>(".agentic-chat-step-head");
    arg?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(head?.getAttribute("aria-expanded")).toBe("true");
  });

  it("reveals a plain argument on tap when it has no link action", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const line = new ActivityLine(parent, { live: false });
    line.startStep("1", "web_search", '{"query":"long search argument that needs revealing"}');
    const arg = parent.querySelector<HTMLElement>(".agentic-chat-step-arg");
    arg?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const reveal = document.querySelector<HTMLElement>('[data-ac="path-reveal"]');
    expect(reveal?.style.display).not.toBe("none");
    expect(reveal?.textContent).toBe("long search argument that needs revealing");
  });
});
