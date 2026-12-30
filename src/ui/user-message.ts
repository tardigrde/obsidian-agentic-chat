import type { App } from "obsidian";

import { FOLDER_PREFIX } from "./autocomplete";
import { stripContextPreamble } from "./composer-input";
import { contextAttachmentLabel, type ContextAttachment } from "./context-attachments";
import { acHook } from "./test-hooks";
import { renderUserImageThumbs } from "./user-image-thumbs";
import type { MessageImageLite } from "../agent/message-content";

export interface UserBubble {
  text: string;
  attachments: ContextAttachment[];
  /** Set for a persisted turn: a click reloads the prompt to rewrite it. */
  editIndex?: number;
  /** The stored prompt text to load for editing when the visible text is shortened. */
  editText?: string;
  historyImages?: MessageImageLite[];
}

/**
 * What the "Attached:" line names. A stored prompt does not name its pictures, the
 * images do, so they go last: the line reads the same sent and redrawn.
 */
function attachedWithImages(attachments: ContextAttachment[], images: MessageImageLite[] = []): ContextAttachment[] {
  const paths = [...new Set(images.flatMap((image) => (image.path ? [image.path] : [])))];
  return [...attachments.filter((entry) => typeof entry !== "string" || !paths.includes(entry)), ...paths];
}

/**
 * Call before a redraw, and the result after it: a message being edited stays
 * marked, so what sending removes stays hidden (#784).
 */
export function holdEditMark(pane: HTMLElement): () => void {
  const editing = pane.querySelector<HTMLElement>(".agentic-chat-user.is-editing")?.dataset.editIndex;
  return () => {
    if (editing !== undefined) pane.querySelector(`.agentic-chat-user[data-edit-index="${editing}"]`)?.addClass("is-editing");
  };
}

/** What a user message shows, sent or queued: its attachments, its pictures, its text. */
export function renderUserContent(el: HTMLElement, app: App, { text, attachments, historyImages }: UserBubble): void {
  const named = attachedWithImages(attachments, historyImages);
  if (named.length > 0) {
    const labels = named.map((entry) =>
      typeof entry === "string" && entry.startsWith(FOLDER_PREFIX)
        ? `${entry.slice(FOLDER_PREFIX.length)}/`
        : contextAttachmentLabel(entry),
    );
    el.createDiv({ cls: "agentic-chat-user-attachments", text: `Attached: ${labels.join(", ")}` });
  }
  renderUserImageThumbs(el, app, attachments, historyImages);
  el.createDiv({ cls: "agentic-chat-user-text", text });
}

export function renderUserBubble(
  parent: HTMLElement,
  host: { readonly app: App; beginEdit(index: number, text: string, el: HTMLElement): void },
  { text, attachments, editIndex, editText, historyImages }: UserBubble,
): void {
  const el = acHook(parent.createDiv({ cls: ["agentic-chat-message", "agentic-chat-user"] }), "user-message");
  renderUserContent(el, host.app, { text, attachments, historyImages });
  // Persisted turns are editable: click to reload the prompt and rewrite it.
  if (editIndex !== undefined) {
    el.addClass("is-editable");
    el.dataset.editIndex = String(editIndex);
    el.setAttribute("aria-label", "Rewind to here: click to edit and resend");
    el.addEventListener("click", (event) => {
      // A thumbnail without a vault path has no handler of its own; its click
      // must not fall through to editing.
      if ((event.target as Element | null)?.closest?.(".agentic-chat-user-images")) return;
      // Don't hijack a text selection inside this bubble (it's selectable for
      // copying); a selection elsewhere on the page shouldn't block editing.
      const selection = window.getSelection();
      if (selection?.toString() && selection.anchorNode && el.contains(selection.anchorNode)) return;
      host.beginEdit(editIndex, stripContextPreamble(editText ?? text), el);
    });
  }
}
