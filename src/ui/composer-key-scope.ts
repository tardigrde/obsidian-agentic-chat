import { type ItemView, Scope } from "obsidian";
import { deletePreviousWord } from "./composer-keys";

/**
 * Obsidian binds Ctrl+W to "close tab" before the textarea sees the key.
 * While the composer has focus, Ctrl+W deletes the previous word, as in a
 * terminal (U3 #7). The scope exists only while the composer is focused, so
 * elsewhere Ctrl+W is Obsidian's again; on macOS, Cmd+W still closes the tab.
 */
export function wireComposerKeyScope(view: ItemView, input: HTMLTextAreaElement): void {
  const scope = new Scope(view.app.scope);
  scope.register(["Ctrl"], "w", (event) => {
    // Mid-composition (IME) the key belongs to the IME: neither delete nor close.
    if (!event.isComposing) deletePreviousWord(input);
    return false;
  });
  let pushed = false;
  const pop = () => {
    if (!pushed) return;
    pushed = false;
    view.app.keymap?.popScope(scope);
  };
  view.registerDomEvent(input, "focus", () => {
    if (pushed) return;
    if (!view.app.keymap) return;
    pushed = true;
    view.app.keymap.pushScope(scope);
  });
  view.registerDomEvent(input, "blur", pop);
  // A popout window that loses OS focus keeps its DOM focus (no blur), and
  // the keymap is one stack for all windows: pop on window blur too. The
  // composer's focus event fires again when its window comes back.
  const win = input.ownerDocument.defaultView;
  if (win) view.registerDomEvent(win, "blur", pop);
  view.register(pop);
}
