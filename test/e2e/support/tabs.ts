import { $, browser } from "@wdio/globals";
import { submitComposer, waitForIdle, waitForTranscript } from "./chat";

/** The chat tabs and the conversation history, driven like a user, for the scenarios. */

const VIEW = "agentic-chat-chat-view";
const ROW = ".agentic-chat-session-row";

export async function tabCount(): Promise<number> {
  return await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length);
}

export async function addTab(): Promise<void> {
  const before = await tabCount();
  await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
  await browser.waitUntil(async () => (await tabCount()) === before + 1, { timeout: 5_000, timeoutMsg: "the + button opened no tab" });
}

export async function selectTab(index: number): Promise<void> {
  await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.click(), index);
  await browser.waitUntil(async () => await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.classList.contains("is-active"), index), {
    timeout: 5_000,
    timeoutMsg: `tab ${index + 1} did not become active`,
  });
}

export async function tabLabels(): Promise<string[]> {
  return await browser.execute(() => Array.from(document.querySelectorAll('[data-ac="tab"] [data-ac="tab-label"]')).map((el) => el.textContent ?? ""));
}

export async function waitForTabLabels(wanted: string[]): Promise<void> {
  await browser.waitUntil(async () => JSON.stringify(await tabLabels()) === JSON.stringify(wanted), { timeout: 5_000, timeoutMsg: `the tabs never showed ${JSON.stringify(wanted)}` });
}

/** Rename a tab: double-click it, type over the selected text, Enter. An empty name clears the label. */
export async function renameTab(index: number, name: string): Promise<void> {
  await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), index);
  await $('[data-ac="tab-input"]').waitForExist({ timeout: 3_000 });
  await browser.keys(name === "" ? "Backspace" : name);
  await browser.keys("Enter");
  await $('[data-ac="tab-input"]').waitForExist({ timeout: 3_000, reverse: true });
}

/** The session file of each tab, in tab order, the active tab, and the files of the tabs that a restart brings back (those with a message). */
export async function openTabs(): Promise<{ paths: string[]; active: number; kept: string[] }> {
  return await browser.executeObsidian(({ app }, viewType) => {
    const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as {
      chatTabs?: { activeIndexValue: number; allTabs(): Array<{ service: { getSessionInfo(): { path?: string; messageCount?: number } | undefined } }> };
    };
    const sessions = (view?.chatTabs?.allTabs() ?? []).map((tab) => tab.service.getSessionInfo());
    return {
      paths: sessions.map((session) => session?.path ?? ""),
      kept: sessions.filter((session) => (session?.messageCount ?? 0) > 0).map((session) => session?.path ?? ""),
      active: view?.chatTabs?.activeIndexValue ?? -1,
    };
  }, VIEW);
}

/** Wait until the tabs show these conversations, with this one active. */
export async function waitForTabs(paths: string[], active: number, why: string): Promise<void> {
  let now = await openTabs();
  const right = () => now.active === active && now.paths.join("\n") === paths.join("\n");
  await browser
    .waitUntil(async () => right() || ((now = await openTabs()), right()), { timeout: 10_000 })
    .catch(() => {
      throw new Error(`${why}: expected tab ${active + 1} of ${JSON.stringify(paths)}, got tab ${now.active + 1} of ${JSON.stringify(now.paths)}`);
    });
}

/** Send a prompt, wait for its answer, and return the conversation's file. */
export async function ask(prompt: string, answer: string): Promise<string> {
  await submitComposer(prompt);
  await waitForTranscript(answer, 30_000);
  await waitForIdle();
  const { paths, active } = await openTabs();
  return paths[active] ?? "";
}

/** `/sessions`, with the list on screen. */
export async function openHistory(): Promise<void> {
  await submitComposer("/sessions");
  await $(".agentic-chat-session-list").waitForExist({ timeout: 10_000 });
}

export async function historyRows(): Promise<string[]> {
  return await browser.execute((row) => Array.from(document.querySelectorAll<HTMLElement>(row)).map((el) => el.innerText.replace(/\s+/g, " ").trim()), ROW);
}

/** Type in the history search until exactly the one conversation is listed. With one conversation in all there is no search field. */
export async function searchHistory(query: string): Promise<void> {
  if (await $(".agentic-chat-session-search").isExisting()) await $(".agentic-chat-session-search").setValue(query);
  await browser.waitUntil(
    async () => {
      const rows = await historyRows();
      return rows.length === 1 && rows[0].toLowerCase().includes(query.toLowerCase());
    },
    { timeout: 5_000, timeoutMsg: `the search for ${JSON.stringify(query)} does not list that one conversation` },
  );
}

/** Load a conversation: `/sessions`, search, click it. */
export async function openFromHistory(query: string): Promise<void> {
  await openHistory();
  await pickFromHistory(query);
}

/** In the open history: search a conversation and click it. */
export async function pickFromHistory(query: string): Promise<void> {
  await searchHistory(query);
  await $(`${ROW} .agentic-chat-session-main`).click();
  await $(".agentic-chat-session-list").waitForExist({ timeout: 5_000, reverse: true });
}
