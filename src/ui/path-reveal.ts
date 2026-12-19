import { acHook } from "./test-hooks";

/**
 * Touch has no hover, so a `title` attribute is invisible on a phone. Wire a
 * truncated path or a basename-only chip so a long-press (or a tap, where the
 * tap has no other action) shows the full text in a visible bubble.
 */

/** Hold this long on a touch screen before the full text appears. */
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
  const el = acHook(doc.createElement("div"), "path-reveal");
  el.className = "agentic-chat-path-reveal";
  el.setAttribute("role", "status");
  el.style.display = "none";
  container.appendChild(el);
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
  el.style.display = "block";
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
    el.style.display = "none";
    state.timer = null;
  }, REVEAL_VISIBLE_MS);
}

export interface FullTextRevealOptions {
  /** Also show on a plain click, for elements whose click has no conflicting action. */
  tap?: boolean;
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
  const win = target.ownerDocument.defaultView;
  let timer: number | null = null;
  let start: { x: number; y: number } | null = null;
  let suppressClick = false;

  const cancel = (): void => {
    if (timer !== null) win?.clearTimeout(timer);
    timer = null;
    start = null;
  };
  const reveal = (): void => {
    suppressClick = true;
    showFullText(target, text);
  };

  target.addEventListener("pointerdown", (event) => {
    suppressClick = false;
    if ((event as PointerEvent).pointerType !== "touch") return;
    cancel();
    start = { x: (event as PointerEvent).clientX, y: (event as PointerEvent).clientY };
    timer = win?.setTimeout(() => {
      timer = null;
      if (!start) return;
      reveal();
    }, FULL_TEXT_LONG_PRESS_MS) ?? null;
  });
  target.addEventListener("pointermove", (event) => {
    if (!start) return;
    const pointer = event as PointerEvent;
    if (Math.hypot(pointer.clientX - start.x, pointer.clientY - start.y) > MOVE_SLOP_PX) cancel();
  });
  target.addEventListener("pointerup", cancel);
  target.addEventListener("pointercancel", cancel);
  target.addEventListener("contextmenu", (event) => {
    if ((event as PointerEvent).pointerType !== "touch") return;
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
    if (options.tap) showFullText(target, text);
  });
}
