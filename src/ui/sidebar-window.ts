import type { Component } from "obsidian";
import { trackKeyboardOverlap } from "./keyboard-overlap";

/** What the chat needs in a phone sidebar: keyboard room before Obsidian 1.16, the right page from 1.16. */
export function fitPhoneSidebar(owner: Component, contentEl: HTMLElement): void {
  trackKeyboardOverlap(owner, contentEl);
  claimSidebarWindow(owner, contentEl);
}

/**
 * Obsidian 1.16 on a phone shows a sidebar as a page of its own. A window or a
 * notice opens in the page that Obsidian marks as active, and that mark can still
 * point at the note page: the window then shows over the note and the chat is gone.
 * A touch in the chat marks the chat's page, as Obsidian does for its own menus.
 */
function claimSidebarWindow(owner: Component, contentEl: HTMLElement): void {
  const claim = () => {
    const doc = contentEl.ownerDocument;
    if (!doc.body.classList.contains("is-sidebar-web-view") || !doc.defaultView) return;
    Object.assign(window, { activeWindow: doc.defaultView, activeDocument: doc });
  };
  // Capture: before the pressed control opens its window.
  owner.registerDomEvent(contentEl, "pointerdown", claim, { capture: true });
  owner.registerDomEvent(contentEl, "keydown", claim, { capture: true });
}
