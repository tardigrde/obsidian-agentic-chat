import { $, browser } from "@wdio/globals";
import { allowApproval, confirmSessionDelete, PENDING_APPROVAL, sendPrompt, submitComposer, waitForIdle, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { held, text, tool } from "../../support/fake-gateway";

/** Two tabs in one chat view: each tab has its own conversation and its own Stop. */

async function selectTab(index: number): Promise<void> {
  await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.click(), index);
  await browser.waitUntil(async () => await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.classList.contains("is-active"), index), { timeout: 5_000 });
}

async function streamStates(): Promise<boolean[]> {
  return await browser.executeObsidian(async ({ app }) => {
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { tabs: Array<{ service: { isStreaming: () => boolean } }> };
    return view.tabs.map((tab) => tab.service.isStreaming());
  });
}

export const stopOneTab: Scenario = {
  id: "SESS-stop-one-tab",
  claims: ["SESS-2"],
  vault: {},
  turns: [held(text("Tab one finished.")), held(text("Tab two should stop."))],
  act: async (gateway) => {
    await sendPrompt("start tab one slow turn");
    await gateway.waitForRequests(1);
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length)) >= 2, { timeout: 5_000 });
    await selectTab(1);
    await submitComposer("start tab two slow turn");
    await gateway.waitForRequests(2);
    await browser.waitUntil(async () => {
      const states = await streamStates();
      return states[0] === true && states[1] === true;
    }, { timeout: 5_000, timeoutMsg: "both tabs did not have a turn in flight" });
    // Stop on tab two ends tab two only.
    await $('[data-ac="stop"]').click();
    await browser.waitUntil(async () => {
      const states = await streamStates();
      return states[0] === true && states[1] === false;
    }, { timeout: 10_000, timeoutMsg: "Stop did not end tab two alone" });
    gateway.release(1);
    try {
      gateway.release(2);
    } catch {
      // The stopped tab's request was closed by the abort.
    }
    await selectTab(0);
    await waitForTranscript("Tab one finished.", 30_000);
  },
  expect: {
    sees: ["Tab one finished."],
    notSees: ["Tab two should stop."],
    vault: {},
    wire: { requests: 2 },
  },
};

async function tabSessionPath(index: number): Promise<string> {
  return await browser.executeObsidian(({ app }, target) => {
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { tabs: Array<{ service: { getSessionInfo: () => { path: string } | null } }> };
    return view.tabs[target]?.service.getSessionInfo()?.path ?? "";
  }, index);
}

/** First line of every session file; a valid file starts with a `session` header. */
async function sessionFileHeads(): Promise<Array<{ path: string; head: string }>> {
  return await browser.executeObsidian(async ({ app }) => {
    const listing = await app.vault.adapter.list(`${app.vault.configDir}/plugins/agentic-chat/sessions`);
    return await Promise.all(
      listing.files
        .filter((path) => path.endsWith(".jsonl"))
        .map(async (path) => ({ path, head: ((await app.vault.adapter.read(path)).split("\n")[0] ?? "").slice(0, 80) })),
    );
  });
}

export const deleteOpenElsewhere: Scenario = {
  id: "SESS-delete-open-in-other-tab",
  claims: ["SESS-7"],
  vault: {},
  turns: [text("Tab zero answer."), text("Tab one answer."), text("Tab one keeps going.")],
  act: async () => {
    await sendPrompt("tab zero conversation");
    await waitForTranscript("Tab zero answer.", 30_000);
    await waitForIdle();
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length)) >= 2, { timeout: 5_000 });
    await selectTab(1);
    await submitComposer("tab one conversation");
    await waitForTranscript("Tab one answer.", 30_000);
    await waitForIdle();
    const deletedPath = await tabSessionPath(1);
    // Delete tab one's conversation from the history list of tab zero.
    await selectTab(0);
    // A toast can cover the button, so the click comes from the page.
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="history"]')?.click());
    await $(".agentic-chat-session-list").waitForExist();
    await browser.waitUntil(async () => await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-session-row")).some((row) => row.innerText.toLowerCase().includes("tab one conversation"))), { timeout: 5_000, timeoutMsg: "history never listed the conversation" });
    await browser.execute(() => {
      const row = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-session-row")).find((entry) => entry.innerText.toLowerCase().includes("tab one conversation"));
      row?.querySelector<HTMLButtonElement>(".agentic-chat-session-delete")?.click();
    });
    await confirmSessionDelete();
    await browser.keys("Escape");
    await browser.waitUntil(async () => !(await $(".agentic-chat-session-list").isExisting()), { timeout: 5_000 });
    // The tab that had it open keeps a valid conversation and goes on.
    await selectTab(1);
    await submitComposer("tab one after the delete");
    await waitForTranscript("Tab one keeps going.", 30_000);
    await waitForIdle();
    const broken = (await sessionFileHeads()).filter((file) => !file.head.includes('"type":"session"'));
    if (broken.length > 0) throw new Error(`session files without a header: ${JSON.stringify(broken)}`);
    if ((await tabSessionPath(1)) === deletedPath) throw new Error("tab one is still on the deleted conversation");
  },
  expect: {
    sees: ["Tab one keeps going."],
    vault: {},
    session: { roles: ["user", "assistant"] },
    wire: { requests: 3 },
  },
};

export const keyboardMovesTabs: Scenario = {
  id: "SESS-tab-keyboard-moves",
  claims: ["SESS-9"],
  vault: {},
  turns: [],
  act: async () => {
    const tabCount = async (): Promise<number> => await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length);
    const activeIndex = async (): Promise<number> => await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>('[data-ac="tab"]')).findIndex((el) => el.classList.contains("is-active")));
    const focusedIndex = async (): Promise<number> => await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>('[data-ac="tab"]')).indexOf(document.activeElement as HTMLElement));
    // Three tabs: add two.
    for (let count = 1; count < 3; count += 1) {
      await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
      await browser.waitUntil(async () => (await tabCount()) === count + 1, { timeout: 5_000, timeoutMsg: "a new tab did not appear" });
    }
    // Start on the last tab, focused, then walk with the arrow keys, Home, and End (wrapping at the ends).
    const press = async (key: string, expected: number): Promise<void> => {
      await browser.keys([key]);
      await browser.waitUntil(
        async () => (await activeIndex()) === expected && (await focusedIndex()) === expected,
        { timeout: 5_000, timeoutMsg: `${key} did not move to and focus tab ${expected}` },
      );
    };
    await browser.execute(() => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[2]?.focus());
    await press("ArrowRight", 0);
    await press("ArrowRight", 1);
    await press("End", 2);
    await press("Home", 0);
    await press("ArrowLeft", 2);
  },
  expect: {
    vault: {},
    wire: { requests: 0 },
  },
};

export const backgroundApproval: Scenario = {
  id: "APPR-background-tab-approval",
  claims: ["APPR-8"],
  vault: {},
  turns: [held(tool("write", { path: "Scenario/Tab.md", content: "from tab one" }, { id: "call_bg1" })), text("Written from tab one.")],
  act: async (gateway) => {
    await sendPrompt("write from tab one");
    await gateway.waitForRequests(1);
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length)) >= 2, { timeout: 5_000 });
    await selectTab(1);
    // The model answers with the write while tab two is in front.
    gateway.release();
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[0]?.getAttribute("data-ac-state") ?? "")) === "needs-you", { timeout: 15_000, timeoutMsg: "tab one never showed the needs-you dot" });
    const seen = await browser.execute(() => ({
      dot: !!document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[0]?.querySelector(".agentic-chat-dot.is-needs-you"),
      activeIsTwo: document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[1]?.classList.contains("is-active") === true,
    }));
    if (!seen.dot) throw new Error("tab one has no orange dot");
    if (!seen.activeIsTwo) throw new Error("the approval switched the tab");
    if (await $(PENDING_APPROVAL).isExisting()) throw new Error("the card shows in the front tab");
    await selectTab(0);
    await allowApproval();
    await waitForTranscript("Written from tab one.", 30_000);
  },
  expect: {
    sees: ["Written from tab one."],
    vault: { created: { "Scenario/Tab.md": "from tab one" } },
    session: { toolResults: { call_bg1: { isError: false } } },
    wire: { requests: 2 },
  },
};
