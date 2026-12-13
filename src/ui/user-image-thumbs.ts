import type { App } from "obsidian";
import type { ContextAttachment } from "./context-attachments";
import { collectUserImageThumbs } from "./image-attachments";
import type { MessageImageLite } from "../agent/message-content";
import { openVaultPath } from "./vault-open";

const MAX_USER_IMAGE_THUMBS = 8;

/**
 * The image thumbnails of a user bubble: live vault-path attachments resolve to
 * resource URLs (a click opens the vault image); replayed vision blocks render
 * from their persisted base64 data. Capped so a turn can't flood the pane.
 */
export function renderUserImageThumbs(
  el: HTMLElement,
  app: App,
  attachments: ContextAttachment[],
  historyImages?: MessageImageLite[],
): void {
  const thumbs = collectUserImageThumbs(
    attachments,
    historyImages,
    (base) => {
      const file = app.vault.getFileByPath(base);
      return file ? app.vault.getResourcePath(file) : null;
    },
    MAX_USER_IMAGE_THUMBS,
  );
  if (thumbs.length === 0) return;
  const wrap = el.createDiv({ cls: "agentic-chat-user-images" });
  for (const thumb of thumbs) {
    const img = wrap.createEl("img", {
      cls: ["agentic-chat-user-image", ...(thumb.path ? ["is-openable"] : [])],
      // Lazy: a long transcript can hold many persisted images.
      attr: { src: thumb.src, alt: thumb.alt, loading: "lazy" },
    });
    img.setAttr("title", thumb.alt);
    if (!thumb.path) continue;
    const path = thumb.path;
    const open = (event: Event): void => {
      // History bubbles are editable: don't let a thumbnail click fall
      // through to the bubble's click-to-edit handler.
      event.stopPropagation();
      openVaultPath(app, path);
    };
    img.setAttrs({ role: "button", tabindex: "0", "aria-label": `Open ${thumb.alt}` });
    img.addEventListener("click", open);
    img.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      open(event);
    });
  }
}
