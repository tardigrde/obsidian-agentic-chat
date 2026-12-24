import { acHook } from "./test-hooks";

/**
 * Touch has no hover, so a `title` attribute is invisible on a phone. Wire a
 * truncated path or a basename-only chip so a long-press (or a tap, where the
 * tap has no other action) shows the full text in a visible bubble.
 */

/** Hold this long on a touch screen for a long-press. */
export const FULL_TEXT_LONG_PRESS_MS = 500;
const MOVE_SLOP_PX = 8;
const REVEAL_VISIBLE_MS = 4000;

interface RevealState {
  el: HTMLElement;
  timer: number | null;
}

const REVEAL_STATE = Symbol("agentic-chat-path-reveal");
type RevealDocument = Document & { [REVEAL_STATE]?: RevealState };

function revealElement(doc: Document, target: HTMLElement): RevealState {
  const container = target.closest<HTMLElement>(".agentic-chat-view") ?? doc.body;
  const host = doc as RevealDocument;
  const existing = host[REVEAL_STATE];
  if (existing?.el.isConnected && existing.el.parentElement === container) return existing;
  existing?.el.remove();
  const el = acHook(container.createDiv({ cls: "agentic-chat-path-reveal", attr: { role: "status" } }), "path-reveal");
  el.hide();
  const state: RevealState = { el, timer: existing?.timer ?? null };
  if (existing?.timer != null) doc.defaultView?.clearTimeout(existing.timer);
  host[REVEAL_STATE] = state;
  return state;
}

/** Show `text` in the document's one reveal bubble, near `target`. */
export function showFullText(target: HTMLElement, text: string): void {
  const doc = target.ownerDocument;
  const win = doc.defaultView;
  if (!win) return;
  const state = revealElement(doc, target);
  const el = state.el;
  el.textContent = text;
  el.show();
  const rect = target.getBoundingClientRect();
  const gap = 6;
  const margin = 8;
  const bubbleWidth = Math.min(el.getBoundingClientRect().width || rect.width, win.innerWidth - margin * 2);
  const left = Math.max(margin, Math.min(rect.left, win.innerWidth - bubbleWidth - margin));
  const below = rect.bottom + gap;
  const top = below + 32 > win.innerHeight ? Math.max(margin, rect.top - 36) : below;
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  if (state.timer !== null) win.clearTimeout(state.timer);
  state.timer = win.setTimeout(() => {
    el.hide();
    state.timer = null;
  }, REVEAL_VISIBLE_MS);
}

/** Touch: `onHold` runs after a hold without moving. A move or a lift cancels it, and so does the returned function. */
export function onLongPress(el: HTMLElement, onHold: () => void): () => void {
  const win = el.ownerDocument.defaultView ?? window;
  let press: { x: number; y: number; timer: number } | null = null;
  const cancel = (): void => {
    if (press) win.clearTimeout(press.timer);
    press = null;
  };
  el.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch") return;
    cancel();
    const timer = win.setTimeout(() => {
      press = null;
      onHold();
    }, FULL_TEXT_LONG_PRESS_MS);
    press = { x: event.clientX, y: event.clientY, timer };
  });
  el.addEventListener("pointermove", (event) => {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOVE_SLOP_PX) cancel();
  });
  el.addEventListener("pointerup", cancel);
  el.addEventListener("pointercancel", cancel);
  return cancel;
}

export interface FullTextRevealOptions {
  /** Also show on a plain click, for elements whose click has no conflicting action. */
  tap?: boolean;
  /** Stop the click after a tap reveal; false lets the click reach the row toggle. */
  swallowClick?: boolean;
}

/**
 * Wire a long-press (touch) to show full text. A click that follows a
 * long-press is swallowed so a chip does not open the note by accident.
 * Register this before the element's own click handlers.
 */
export function wireFullTextReveal(
  target: HTMLElement,
  text: string,
  options: FullTextRevealOptions = {},
): void {
  if (!text) return;
  let suppressClick = false;
  let lastPointerType: string | undefined;

  const reveal = (): void => {
    suppressClick = true;
    showFullText(target, text);
  };

  target.addEventListener("pointerdown", (event) => {
    suppressClick = false;
    lastPointerType = event.pointerType;
  });
  const cancel = onLongPress(target, reveal);
  target.addEventListener("contextmenu", (event) => {
    if (event.pointerType !== "touch") return;
    // A touch long-press also opens the system context menu; show our bubble instead.
    event.preventDefault();
    cancel();
    reveal();
  });
  target.addEventListener("click", (event) => {
    if (suppressClick) {
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!options.tap || lastPointerType === "mouse") return;
    showFullText(target, text);
    // Tap-only reveal replaces the element's click action (e.g. opening a linked note).
    if (options.swallowClick !== false) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  });
}
