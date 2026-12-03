import { browser } from "@wdio/globals";

export type Visibility = {
  found: boolean;
  /** Width and height above zero. */
  sized: boolean;
  /** Not `display: none`, `visibility: hidden`, or opacity 0 on it or an ancestor. */
  styled: boolean;
  /** The center is inside the window after a scroll into view. */
  inWindow: boolean;
  /** A click at the center lands on the element, not on something above it. */
  onTop: boolean;
  /** What is on top instead, when `onTop` is false. */
  coveredBy: string;
};

/**
 * What a user would see of the first element that matches `selector`, in the
 * current window. It replaces a screenshot as proof that UI is visible: a
 * screenshot shows it once, this assertion fails when it is gone.
 */
export async function visibility(selector: string): Promise<Visibility> {
  return await browser.execute((sel) => {
    const element = document.querySelector<HTMLElement>(sel);
    const none = { found: false, sized: false, styled: false, inWindow: false, onTop: false, coveredBy: "" };
    if (!element) return none;
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = element.getBoundingClientRect();
    let styled = true;
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) styled = false;
    }
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const inWindow = x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
    const target = inWindow ? document.elementFromPoint(x, y) : null;
    const onTop = target !== null && (target === element || element.contains(target));
    const coveredBy = onTop || !(target instanceof HTMLElement) ? "" : `${target.tagName.toLowerCase()}.${target.className.toString().slice(0, 80)}`;
    return { found: true, sized: rect.width > 0 && rect.height > 0, styled, inWindow, onTop, coveredBy };
  }, selector);
}

/**
 * Assert that a user can see and click `selector`. Polls, because Obsidian
 * renders after the action that opens a view.
 */
export async function expectUserSees(selector: string, { timeout = 5_000 } = {}): Promise<void> {
  let last: Visibility | undefined;
  try {
    await browser.waitUntil(
      async () => {
        last = await visibility(selector);
        return last.found && last.sized && last.styled && last.inWindow && last.onTop;
      },
      { timeout, interval: 100 },
    );
  } catch {
    throw new Error(`a user cannot see ${selector}: ${JSON.stringify(last)}`);
  }
}
