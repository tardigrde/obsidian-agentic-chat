import { $, browser } from "@wdio/globals";
import { confirmSessionDelete, openChat, submitComposer, transcriptText, waitForRestoredTabs, waitForTranscript } from "../support/chat";
import { clearNotices, type Scenario } from "../support/scenario";
import { must, noticeText, restartPlugin } from "../support/settings-scenario";
import { addTab, ask, historyRows, openFromHistory, openHistory, openTabs, pickFromHistory, renameTab, searchHistory, selectTab, tabCount, tabLabels, waitForTabLabels, waitForTabs } from "../support/tabs";
import { addProfiles, HOME, requestOf, senders, waitForPill } from "../support/profiles";
import { clickConfirmModalButton, clickSettingButton, closeAgenticChatSettings, openAgenticChatSettings, readSettingText, selectSettingsTab, setSettingSelect, setSettingText } from "../support/settings-ui";
import { pickSuggestion, suggestionTexts } from "../support/suggest";
import { expectUserSees } from "../support/visible";
import { held, text } from "../../support/fake-gateway";

/** The tab strip and the conversation history. */

export const fiveTabsAndOverflow: Scenario = {
  id: "SESS-five-tabs-overflow",
  claims: ["SESS-1"],
  turns: [],
  act: async () => {
    while ((await tabCount()) < 5) await addTab();
    must(await browser.execute(() => document.querySelector<HTMLButtonElement>('[data-ac="tab-add"]')?.disabled === true), "a sixth tab can be opened");
    const names = ["Reading list", "Weekly review", "Vendor shortlist", "Daily notes", "Errands"];
    for (const [index, name] of names.entries()) await renameTab(index, name);
    await waitForTabLabels(names);
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="view"]')?.style.setProperty("width", "360px"));
    try {
      await browser.waitUntil(async () => /\+\d/.test(await $('[data-ac="tab-overflow"]').getText()), { timeout: 5_000, timeoutMsg: "a narrow pane shows no +N" });
      const strip = await browser.execute(() => {
        const tabs = Array.from(document.querySelectorAll<HTMLElement>('[data-ac="tab"]'));
        const shown = (tab: HTMLElement) => tab.getBoundingClientRect().width > 0;
        return {
          hidden: tabs.filter((tab) => !shown(tab)).map((tab) => tab.querySelector('[data-ac="tab-label"]')?.textContent ?? ""),
          count: document.querySelector<HTMLElement>('[data-ac="tab-overflow"]')?.innerText.trim() ?? "",
        };
      });
      must(strip.hidden.length > 0 && strip.count.includes(`+${strip.hidden.length}`), `${strip.hidden.length} tabs are hidden, and the menu says ${strip.count}`);
      await $('[data-ac="tab-overflow"]').click();
      await expectUserSees('[data-ac="tab-menu"]');
      const items = await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>('[data-ac="tab-menu"] .agentic-chat-menu-item')).map((item) => item.innerText));
      for (const name of strip.hidden) must(items.some((item) => item.includes(name)), `the +N menu lacks the hidden tab ${name}: ${JSON.stringify(items)}`);
      // The menu opens a hidden tab.
      const target = strip.hidden[0];
      await browser.execute((name) => Array.from(document.querySelectorAll<HTMLElement>('[data-ac="tab-menu"] .agentic-chat-menu-item')).find((item) => item.innerText.includes(name))?.click(), target);
      await browser.waitUntil(async () => (await browser.execute(() => document.querySelector('[data-ac="tab"].is-active [data-ac="tab-label"]')?.textContent)) === target, { timeout: 5_000, timeoutMsg: `the +N menu did not open ${target}` });
      await expectUserSees('[data-ac="tab"].is-active');
    } finally {
      await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="view"]')?.style.removeProperty("width"));
    }
  },
  expect: { wire: { requests: 0 } },
};

/** What the history lists for the one conversation that `query` finds. */
async function conversationName(query: string): Promise<string> {
  await openHistory();
  await searchHistory(query);
  const name = await browser.execute(() => document.querySelector<HTMLElement>(".agentic-chat-session-row .agentic-chat-session-title")?.innerText.trim() ?? "");
  await browser.keys("Escape");
  await $(".agentic-chat-session-list").waitForExist({ timeout: 5_000, reverse: true });
  return name;
}

export const tabRename: Scenario = {
  id: "SESS-tab-rename",
  claims: ["SESS-3", "SESS-4"],
  turns: [text("The vendor plan is ready.")],
  act: async () => {
    await ask("Plan the vendor review", "The vendor plan is ready.");
    const name = await conversationName("vendor review");
    must(name !== "", "the history shows no conversation name");
    await renameTab(0, "Vendors");
    await waitForTabLabels(["Vendors"]);
    await restartPlugin();
    await waitForTranscript("The vendor plan is ready.");
    await waitForTabLabels(["Vendors"]);
    must((await conversationName("vendor review")) === name, "the tab rename changed the conversation name");
    await renameTab(0, "");
    await waitForTabLabels(["1"]);
  },
  expect: { sees: ["The vendor plan is ready."], session: { roles: ["user", "assistant"] }, wire: { requests: 1 } },
};

/** The history dialog and its buttons stay inside the phone screen, and a finger can hit them. */
async function mustFitPhone(): Promise<void> {
  await $(".modal-container .modal").waitForStable({ timeout: 5_000 });
  const wrong = await browser.execute(() => {
    const found: string[] = [];
    for (const selector of [".modal-container .modal", ".agentic-chat-session-search", ".agentic-chat-session-list", ".agentic-chat-session-row"]) {
      const box = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
      if (!box || box.width === 0 || box.left < 0 || box.right > window.innerWidth) found.push(`${selector} does not fit`);
    }
    for (const selector of [".agentic-chat-session-rename", ".agentic-chat-session-delete"]) {
      const box = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
      if (!box || box.width < 44 || box.height < 44 || box.right > window.innerWidth) found.push(`${selector} is too small for a finger or off the screen`);
    }
    return found;
  });
  must(wrong.length === 0, `at phone width ${wrong.join(", ")}`);
  for (const selector of [".agentic-chat-session-search", ".agentic-chat-session-row .agentic-chat-session-main", ".agentic-chat-session-row .agentic-chat-session-delete"]) await expectUserSees(selector);
}

const HISTORY_TURNS = [text("Herons eat fish."), text("Otters eat crabs.")];
const HISTORY_EXPECT: Scenario["expect"] = { sees: ["Herons eat fish."], session: { roles: ["user", "assistant"], contains: ["Wetland notes"] }, wire: { requests: 2 } };

/** Search, rename, load, and delete in the history dialog. */
async function useHistory(phone: boolean): Promise<void> {
  await ask("Tell me about herons", "Herons eat fish.");
  await submitComposer("/new");
  await ask("Tell me about otters", "Otters eat crabs.");
  await openHistory();
  if (phone) await mustFitPhone();
  await searchHistory("herons");
  // Rename in the list.
  await $(".agentic-chat-session-row .agentic-chat-session-rename").click();
  await $(".agentic-chat-session-rename-input").setValue("Wetland notes");
  await browser.keys("Enter");
  await browser.waitUntil(async () => (await historyRows())[0]?.includes("Wetland notes") === true, { timeout: 5_000, timeoutMsg: "the renamed conversation does not show its new name" });
  await searchHistory("Wetland");
  // Delete asks first. Cancel keeps it, and loading it shows its messages.
  await $(".agentic-chat-session-row .agentic-chat-session-delete").click();
  const cancel = $("//div[contains(@class,'modal-container')]//button[normalize-space()='Cancel']");
  await cancel.waitForDisplayed({ timeout: 5_000, timeoutMsg: "the delete did not ask first" });
  if (phone) await cancel.waitForStable({ timeout: 5_000 });
  await cancel.click();
  await cancel.waitForExist({ timeout: 5_000, reverse: true });
  must((await historyRows()).length === 1, "Cancel deleted the conversation");
  await $(".agentic-chat-session-row .agentic-chat-session-main").click();
  await waitForTranscript("Herons eat fish.");
  // Now confirm the delete of the other one.
  await openHistory();
  await searchHistory("otters");
  await $(".agentic-chat-session-row .agentic-chat-session-delete").click();
  await confirmSessionDelete();
  await browser.waitUntil(async () => (await historyRows()).length === 0, { timeout: 5_000, timeoutMsg: "the deleted conversation is still listed" });
  await browser.keys("Escape");
  await $(".agentic-chat-session-list").waitForExist({ timeout: 5_000, reverse: true });
}

export const historyDialog: Scenario = {
  id: "SESS-history",
  claims: ["SESS-5", "SESS-6"],
  turns: HISTORY_TURNS,
  act: async () => await useHistory(false),
  expect: HISTORY_EXPECT,
};

export const historyOnPhone: Scenario = {
  id: "SESS-history-phone",
  claims: ["SESS-8"],
  phone: "only",
  turns: HISTORY_TURNS,
  act: async () => await useHistory(true),
  expect: HISTORY_EXPECT,
};

export const historyOpensTabs: Scenario = {
  id: "SESS-history-opens-tabs",
  claims: ["SESS-11"],
  turns: [text("Answer about apples."), text("Answer about pears."), text("Answer about plums."), text("Answer about figs."), held(text("More about figs."))],
  act: async (gateway) => {
    const apples = await ask("Tell me about apples", "Answer about apples.");
    await submitComposer("/new");
    const pears = await ask("Tell me about pears", "Answer about pears.");
    await submitComposer("/new");
    const plums = await ask("Tell me about plums", "Answer about plums.");
    await submitComposer("/new");
    const figs = await ask("Tell me about figs", "Answer about figs.");
    // A new tab.
    await openFromHistory("apples");
    await waitForTranscript("Answer about apples.");
    await waitForTabs([figs, apples], 1, "a conversation from history did not open in a new tab");
    // Already open: switch to its tab. Already on screen: nothing changes.
    await openFromHistory("figs");
    await waitForTabs([figs, apples], 0, "an open conversation did not switch to its tab");
    // It must not stop a turn that runs there.
    await submitComposer("And more?");
    await gateway.waitForRequests(5);
    await $('[data-ac="view"] [aria-label="Conversation history"]').click();
    await $(".agentic-chat-session-list").waitForExist({ timeout: 10_000 });
    await pickFromHistory("figs");
    await waitForTabs([figs, apples], 0, "opening the conversation on screen changed the tabs");
    gateway.release();
    await waitForTranscript("More about figs.", 30_000);
    must((await transcriptText()).includes("Answer about figs."), "opening the conversation on screen changed its text");
    // An empty current tab is reused.
    await addTab();
    await openFromHistory("pears");
    await waitForTranscript("Answer about pears.");
    await waitForTabs([figs, apples, pears], 2, "the empty tab was not reused");
    // Five tabs: the current one is replaced, and a notice says so.
    await addTab();
    await addTab();
    await selectTab(0);
    const five = (await openTabs()).paths;
    must(five.length === 5, `${five.length} tabs are open, not five`);
    await clearNotices();
    await openFromHistory("plums");
    await waitForTranscript("Answer about plums.");
    await waitForTabs([plums, ...five.slice(1)], 0, "with five tabs open the current one was not replaced");
    const notice = await noticeText();
    must(notice.includes("5 tabs are open, so this conversation replaced the current one."), `no notice says that the tab was replaced: ${JSON.stringify(notice)}`);
  },
  expect: { sees: ["Answer about plums."], notSees: ["Answer about figs."], session: { roles: ["user", "assistant"] }, wire: { requests: 5 } },
};

export const tabsComeBack: Scenario = {
  id: "SESS-tabs-come-back",
  claims: ["SESS-12"],
  turns: [text("Answer about apples."), text("Answer about pears."), text("Answer about plums.")],
  act: async () => {
    const apples = await ask("Tell me about apples", "Answer about apples.");
    await addTab();
    await selectTab(1);
    const pears = await ask("Tell me about pears", "Answer about pears.");
    await addTab();
    await selectTab(2);
    const plums = await ask("Tell me about plums", "Answer about plums.");
    await selectTab(1);
    await restartPlugin();
    await waitForTabs([apples, pears, plums], 1, "the tabs did not come back after a plugin reload");
    await waitForTranscript("Answer about pears.");
    await expectUserSees('[data-ac="tab"]:nth-of-type(2).is-active');
    // Another device deleted the first conversation; then Obsidian restarts.
    await browser.executeObsidian(async ({ app }, file) => await app.vault.adapter.remove(file), apples);
    await browser.reloadObsidian();
    await openChat();
    await waitForRestoredTabs();
    await waitForTabs([pears, plums], 0, "after a restart, the tabs are not the ones whose conversation still exists");
    await waitForTranscript("Answer about pears.");
    must(JSON.stringify(await tabLabels()) === '["1","2"]', "the tab strip shows other tabs");
  },
  expect: { sees: ["Answer about pears."], notSees: ["Answer about apples."], session: { roles: ["user", "assistant"] }, wire: { requests: 3 } },
};

/** Pick a profile for this chat: the list opens from the model pill or from `/model`. */
async function switchProfile(from: "pill" | "/model", name: string): Promise<void> {
  if (from === "pill") await $('[data-ac="model-pill"]').click();
  else await submitComposer("/model");
  await expectUserSees(".prompt .suggestion-item");
  await pickSuggestion("Switch profile…");
  await pickSuggestion(name);
}

export const switchProfileOfOneChat: Scenario = {
  id: "SESS-switch-profile",
  claims: ["SESS-13"],
  turns: [text("Home one."), text("Work one."), text("Spare one."), text("Home two.")],
  act: async () => {
    await addProfiles(["work", "spare"]);
    await ask("first", "Home one.");
    await addTab();
    await selectTab(1);
    await switchProfile("pill", "Profile work");
    await waitForPill("work-model", "a switch from the pill");
    await ask("second", "Work one.");
    await switchProfile("/model", "Profile spare");
    await waitForPill("spare-model", "a switch with /model");
    await ask("third", "Spare one.");
    // The other chat did not move.
    await selectTab(0);
    await waitForPill("fake-model", "the other chat");
    await ask("fourth", "Home two.");
  },
  expect: {
    sees: ["Home one.", "Home two."],
    wire: {
      requests: 4,
      custom: (requests) => {
        const wanted = [HOME, requestOf("work"), requestOf("spare"), HOME];
        return JSON.stringify(senders(requests)) === JSON.stringify(wanted) ? [] : [`the chats sent ${JSON.stringify(senders(requests))}, expected ${JSON.stringify(wanted)}`];
      },
    },
  },
};

async function editProfile(name: string, steps: () => Promise<void>): Promise<void> {
  await openAgenticChatSettings();
  try {
    await selectSettingsTab("Models");
    await setSettingSelect("Profile", name.replace("Profile ", ""));
    await browser.waitUntil(async () => (await readSettingText("Name")) === name, { timeout: 5_000, timeoutMsg: `Settings does not show ${name}` });
    await steps();
  } finally {
    await closeAgenticChatSettings();
  }
}

/** The chat in front is readable, sends nothing, keeps the typed words, and offers the profiles. */
async function mustAskForProfile(answer: string, reason: string): Promise<void> {
  await waitForPill("Pick a profile", "a chat that lost its profile");
  must((await transcriptText()).includes(answer), "the chat that lost its profile does not show its messages");
  await submitComposer("my unsent words");
  await expectUserSees(".prompt .suggestion-item");
  await waitForTranscript(reason);
  must((await suggestionTexts()).some((row) => row.startsWith("OpenAI-compatible")), "the profiles are not offered");
  must((await $('[data-ac="composer-input"]').getValue()) === "my unsent words", "the unsent words are gone");
}

export const lostProfile: Scenario = {
  id: "SESS-lost-profile",
  claims: ["SESS-14"],
  turns: [text("Work one."), text("Spare one."), text("Home at last.")],
  act: async (gateway) => {
    await addProfiles(["work", "spare"]);
    await switchProfile("pill", "Profile work");
    await waitForPill("work-model", "a switch from the pill");
    await ask("first", "Work one.");
    await addTab();
    await selectTab(1);
    await switchProfile("pill", "Profile spare");
    await waitForPill("spare-model", "a switch from the pill");
    await ask("second", "Spare one.");
    // One profile moves to a hosted server and loses its key; the other is deleted.
    await editProfile("Profile spare", async () => {
      await setSettingText("Base URL", "https://gateway.invalid/v1");
      await clickSettingButton("API key", "Forget");
    });
    await mustAskForProfile("Spare one.", "has no API key");
    await browser.keys("Escape");
    await editProfile("Profile work", async () => {
      await clickSettingButton("Copy or delete", "Delete");
      await clickConfirmModalButton("Delete profile");
    });
    await selectTab(0);
    await mustAskForProfile("Work one.", "model profile no longer exists");
    must(gateway.chatRequests.length === 2, "a chat without its profile sent a request");
    await pickSuggestion("OpenAI-compatible");
    await waitForPill("fake-model", "the picked profile");
    await ask("my unsent words", "Home at last.");
  },
  expect: {
    sees: ["Work one.", "Home at last."],
    session: { roles: ["user", "assistant", "user", "assistant"] },
    wire: { requests: 3, custom: (requests) => (senders(requests)[2] === HOME ? [] : [`the last request went to ${String(senders(requests)[2])}`]) },
  },
};

export const closedWhileWorking: Scenario = {
  id: "SESS-closed-while-working",
  claims: ["SESS-15"],
  turns: [held(text("NEVER-SHOWN-REPORT")), text("The report is here now.")],
  act: async (gateway) => {
    await submitComposer("write the heron report");
    await gateway.waitForRequests(1);
    const { paths } = await openTabs();
    await addTab();
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab"] [data-ac="tab-close"]')?.click());
    await browser.waitUntil(async () => (await tabCount()) === 1, { timeout: 5_000, timeoutMsg: "the tab with the running turn did not close" });
    await openFromHistory("heron report");
    await waitForTabs([paths[0]], 0, "the closed conversation did not open again");
    // The reason in plain words, and the message to try again.
    await waitForTranscript("Stopped: this chat was closed while it worked.");
    const shown = await transcriptText();
    must(shown.includes("write the heron report"), "the message of the closed chat is gone");
    must(!/aborted/i.test(shown), "the chat shows the word of the program for the stop");
    await expectUserSees('[aria-label="Retry the failed request"]');
    await $('[aria-label="Retry the failed request"]').click();
    await waitForTranscript("The report is here now.", 30_000);
  },
  expect: {
    sees: ["write the heron report", "The report is here now."],
    notSees: ["NEVER-SHOWN-REPORT", "Stopped:"],
    session: { roles: ["user", "assistant"], contains: ["chat_closed"] },
    wire: { requests: 2 },
  },
};
