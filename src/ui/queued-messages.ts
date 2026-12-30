import { setIcon, type App } from "obsidian";
import type { ChatTabWorkingState, QueuedMessage } from "./chat-tab-state";
import { parseInlineInstruction } from "./composer-input";
import { contextAttachmentKey } from "./context-attachments";
import { acHook } from "./test-hooks";
import { renderUserContent } from "./user-message";

/** Status line after a turn that did not finish gave its queued texts back. */
export const QUEUE_RETURNED_STATUS = "The turn did not finish. Your queued text is back in the composer.";

/**
 * Take `messages` (all, by default) out of the queue. Their chips go back to
 * the tab. Returns the composer text: the queued texts in order, above `typed`.
 */
export function takeBackQueued(state: ChatTabWorkingState, typed: string, messages: readonly QueuedMessage[] = [...state.queued]): string {
  state.queued = state.queued.filter((entry) => !messages.includes(entry));
  const keys = new Set(state.attachments.map(contextAttachmentKey));
  for (const entry of messages.flatMap((message) => message.attachments)) {
    if (keys.has(contextAttachmentKey(entry))) continue;
    keys.add(contextAttachmentKey(entry));
    state.attachments.push(entry);
  }
  return [...messages.map((message) => message.text), typed.trim() ? typed : ""].filter(Boolean).join("\n\n");
}

export interface MessageQueueDeps {
  app: App;
  state: () => ChatTabWorkingState;
  messagesEl: () => HTMLElement;
  inputEl: () => HTMLTextAreaElement;
  setComposerValueQuiet: (value: string) => void;
  effectiveActiveNote: () => string | null;
  /** Redraw the chips and the queue. */
  renderChips: () => void;
  pushHistory: (text: string) => void;
  scrollToBottom: (options?: { force?: boolean }) => void;
  /** The queue may have changed: keep the saved layout in step. */
  onDrawn: () => void;
}

/** The messages that wait for the running turn: dashed bubbles at the end of the chat. */
export class MessageQueue {
  constructor(private readonly deps: MessageQueueDeps) {}

  /** Hold the composer text, with its chips, until the turns before it end. */
  add(): void {
    const state = this.deps.state();
    const text = this.deps.inputEl().value.trim();
    if (!text) return;
    // A command and a standing instruction take no chips: those wait for the next message.
    const withChips = !text.startsWith("/") && parseInlineInstruction(text) === null;
    state.queued.push({ text, attachments: withChips ? state.attachments : [], activeNote: this.deps.effectiveActiveNote() });
    if (withChips) state.attachments = [];
    this.deps.pushHistory(text);
    this.deps.setComposerValueQuiet("");
    this.deps.renderChips();
    this.deps.scrollToBottom({ force: true });
  }

  /** The texts and chips of `messages` (all, by default) go back to the composer, unsent. */
  giveBack(messages?: readonly QueuedMessage[]): void {
    if (this.deps.state().queued.length === 0) return;
    this.deps.setComposerValueQuiet(takeBackQueued(this.deps.state(), this.deps.inputEl().value, messages));
    this.deps.renderChips();
  }

  /** The X: the message is gone; ArrowUp still recalls its text. */
  private remove(message: QueuedMessage): void {
    const state = this.deps.state();
    state.queued = state.queued.filter((entry) => entry !== message);
    this.deps.renderChips();
    this.deps.inputEl().focus();
  }

  /** The pencil: the message leaves the queue and is a draft again. */
  private edit(message: QueuedMessage): void {
    if (!this.deps.state().queued.includes(message)) return;
    this.giveBack([message]);
    this.deps.inputEl().focus();
  }

  render(): void {
    const { queued } = this.deps.state();
    const messagesEl = this.deps.messagesEl();
    messagesEl.querySelector(":scope > .agentic-chat-queue")?.remove();
    if (queued.length > 0) {
      const list = messagesEl.createDiv({ cls: "agentic-chat-queue" });
      queued.forEach((message, index) => this.renderMessage(list, message, index));
    }
    this.deps.onDrawn();
  }

  private renderMessage(list: HTMLElement, message: QueuedMessage, index: number): void {
    const el = acHook(list.createDiv({ cls: "agentic-chat-queued" }), "queued-message");
    renderUserContent(el, this.deps.app, message);
    const foot = el.createDiv({ cls: "agentic-chat-queued-foot" });
    foot.createSpan({
      cls: "agentic-chat-queued-label",
      text: index === 0 ? "Queued. Sends after this turn." : `Queued. Number ${index + 1} in line.`,
    });
    const button = (icon: string, label: string, onClick: () => void): HTMLElement => {
      const buttonEl = foot.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": label } });
      setIcon(buttonEl, icon);
      buttonEl.addEventListener("click", onClick);
      return buttonEl;
    };
    acHook(button("pencil", "Edit the queued message", () => this.edit(message)), "queued-edit");
    acHook(button("x", "Delete the queued message", () => this.remove(message)), "queued-delete");
  }
}
