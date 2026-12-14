import { Platform, type Component } from "obsidian";

/**
 * How many pixels of a view's bottom the on-screen keyboard covers. On a phone the app
 * container shrinks above the keyboard but the sidebar drawer does not, so the covered
 * part is the view's bottom minus the app container's bottom (never negative).
 */
export function keyboardOverlap(viewBottom: number, appBottom: number): number {
  if (!Number.isFinite(viewBottom) || !Number.isFinite(appBottom)) return 0;
  return Math.max(0, Math.round(viewBottom - appBottom));
}

/**
 * Phone: the app container shrinks above the on-screen keyboard but the sidebar drawer
 * does not, so the keyboard covers the bottom of the view. Publish how far as
 * --ac-keyboard-overlap (view bottom minus app container bottom). Obsidian's
 * --keyboard-height is not used: it also counts the space under the view (a big gap),
 * and the visual viewport does not change in Obsidian mobile.
 */
export function trackKeyboardOverlap(owner: Component, contentEl: HTMLElement): void {
  if (!Platform.isMobile) return;
  const doc = contentEl.ownerDocument;
  const update = () => {
    const app = doc.querySelector(".app-container");
    const appBottom = app ? app.getBoundingClientRect().bottom : Number.POSITIVE_INFINITY;
    const overlap = keyboardOverlap(contentEl.getBoundingClientRect().bottom, appBottom);
    contentEl.style.setProperty("--ac-keyboard-overlap", `${overlap}px`);
  };
  const app = doc.querySelector(".app-container");
  if (app && typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(update);
    observer.observe(app);
    owner.register(() => observer.disconnect());
  }
  owner.registerDomEvent(contentEl, "focusin", () => window.setTimeout(update, 300));
  owner.registerDomEvent(contentEl, "focusout", () => window.setTimeout(update, 300));
  update();
}
