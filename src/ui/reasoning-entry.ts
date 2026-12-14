import { setIcon } from "obsidian";
import { formatShortElapsed } from "./format";

/**
 * The reasoning of one assistant message: its own row in the activity body,
 * in event order between the tool rows of its model call (U3 #3). Folded, as
 * in OpenCode desktop (U4 #3): bold `Thought` and its time, no body text; a
 * chevron shows on hover and focus; a click opens the full trace.
 */
export class ReasoningEntry {
  private readonly head: HTMLElement;
  private readonly label: HTMLElement;
  private readonly timeEl: HTMLElement;
  private readonly body: HTMLElement;
  private readonly startedAt = performance.now();

  constructor(readonly el: HTMLElement) {
    this.head = el.createDiv({
      cls: "agentic-chat-thought-head",
      attr: { role: "button", tabindex: "0", "aria-expanded": "false" },
    });
    this.label = this.head.createSpan({ cls: "agentic-chat-thought-label", text: "Thinking" });
    this.timeEl = this.head.createSpan({ cls: "agentic-chat-thought-time" });
    const chevron = this.head.createSpan({ cls: "agentic-chat-thought-chevron", attr: { "aria-hidden": "true" } });
    setIcon(chevron, "chevron-right");
    this.body = el.createDiv({ cls: "agentic-chat-thought-text" });
    // A folded trace opens by click, Enter, or Space (keyboard users too).
    const toggle = () => this.setExpanded(!el.hasClass("is-expanded"));
    this.head.addEventListener("click", toggle);
    this.head.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggle();
    });
    this.sync();
  }

  get text(): string {
    return this.body.textContent ?? "";
  }

  get expanded(): boolean {
    return this.el.hasClass("is-expanded");
  }

  setExpanded(expanded: boolean): void {
    this.el.toggleClass("is-expanded", expanded);
    this.head.setAttr("aria-expanded", String(expanded));
  }

  append(text: string): void {
    this.body.appendText(text);
    this.sync();
  }

  /** `Thought 3s`; a near-instant trace (history replay) shows `Thought` alone. */
  settle(): void {
    const elapsed = performance.now() - this.startedAt;
    this.label.setText("Thought");
    this.timeEl.setText(elapsed < 1000 ? "" : formatShortElapsed(elapsed));
    this.el.addClass("is-done");
  }

  remove(): void {
    this.el.remove();
  }

  private sync(): void {
    this.el.toggleClass("is-empty", !this.text.trim());
  }
}
