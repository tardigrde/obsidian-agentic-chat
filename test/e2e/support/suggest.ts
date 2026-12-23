import { browser } from "@wdio/globals";
import { focusSettingsWindow } from "./settings-ui";

/** Titles of the suggestion list on screen in the current window. */
export async function suggestionTexts(): Promise<string[]> {
  return await browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>(".prompt .suggestion-item")).map((item) => item.innerText.replace(/\s+/g, " ").trim()),
  );
}

/**
 * Click the suggestion that starts with `label`. With `anyWindow`, the list may
 * be in the main window or the settings popout; focus returns to the settings.
 */
export async function pickSuggestion(label: string, { anyWindow = false } = {}): Promise<void> {
  const click = async (): Promise<boolean> => {
    const handles = anyWindow ? await browser.getWindowHandles() : [await browser.getWindowHandle()];
    for (const handle of handles) {
      if (anyWindow) await browser.switchToWindow(handle);
      const clicked = await browser.execute((start) => {
        const item = Array.from(document.querySelectorAll<HTMLElement>(".prompt .suggestion-item")).find((candidate) => candidate.innerText.trim().startsWith(start));
        item?.click();
        return Boolean(item);
      }, label);
      if (clicked) return true;
    }
    return false;
  };
  await browser.waitUntil(click, { timeout: 10_000, interval: 200, timeoutMsg: `no suggestion starts with "${label}"` });
  if (anyWindow) await focusSettingsWindow();
}
