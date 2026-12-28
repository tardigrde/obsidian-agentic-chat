import { $, browser, expect } from "@wdio/globals";
import { after, describe, it } from "mocha";
import { fail, held, text, tool } from "../../support/fake-gateway";
import { openChat, stopFromComposer, submitComposer, waitForApproval, waitForIdle, waitForTranscript } from "../support/chat";
import { expectUserSees } from "../support/visible";
import { closeGateway, useGateway } from "../support/wire";

/**
 * What the chat tells you while you wait (TURN-14), after a change that did not
 * run (TURN-15), and where a conversation goes when you open it from history or
 * reload the plugin (SESS-11, SESS-12).
 */

const VIEW = "agentic-chat-chat-view";
const ACTIVITY = '[data-ac="activity"]';

/** Each tab's conversation file, and which tab is active. */
async function openTabs(): Promise<{ paths: string[]; active: number }> {
  return await browser.executeObsidian(({ app }, viewType) => {
    const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as {
      chatTabs?: { activeIndexValue: number; allTabs(): Array<{ service: { getSessionInfo(): { path?: string } | undefined } }> };
    };
    return {
      paths: (view?.chatTabs?.allTabs() ?? []).map((tab) => tab.service.getSessionInfo()?.path ?? ""),
      active: view?.chatTabs?.activeIndexValue ?? -1,
    };
  }, VIEW);
}

async function reloadPlugin(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    const plugins = (app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins;
    await plugins.disablePlugin("agentic-chat");
    await plugins.enablePlugin("agentic-chat");
  });
  await openChat();
}

async function newConversation(): Promise<void> {
  await browser.executeObsidianCommand("agentic-chat:new-conversation");
  await waitForIdle();
}

async function ask(prompt: string, answer: string): Promise<void> {
  await submitComposer(prompt);
  await waitForTranscript(answer);
  await waitForIdle();
}

describe("waiting, not-run changes, and tabs", function () {
  after(async function () {
    await closeGateway();
  });

  it("says a failed request is being retried, and shows the time waited", async function () {
    const gateway = await useGateway([fail(503, "upstream is down"), held(text("Answered on the second try."))]);
    await submitComposer("Are you there?");
    await gateway.waitForRequests(2, { timeoutMs: 20_000 });

    await expectUserSees(`${ACTIVITY} .agentic-chat-activity-state`);
    await expect($(`${ACTIVITY} .agentic-chat-activity-state`)).toHaveText("· Server error (503), retry 1 of 2");
    await expectUserSees(`${ACTIVITY} .agentic-chat-activity-time`);

    gateway.release();
    await waitForTranscript("Answered on the second try.");
    await waitForIdle();
  });

  it("does not show a finished turn as plain green when a write did not run", async function () {
    await useGateway([tool("write", { path: "E2E-Not-Run.md", content: "never written" })]);
    await submitComposer("Create the note");
    await waitForApproval();
    await stopFromComposer();
    await waitForIdle();

    const notRun = `${ACTIVITY}[data-ac-state="partial"] .agentic-chat-activity-not-run`;
    await expectUserSees(notRun);
    await expect($(notRun)).toHaveText("1 not run");
    // A stopped write has nothing to show in its open row: no grey bar.
    await $(ACTIVITY + ' .agentic-chat-activity-head').click();
    await expect($(`${ACTIVITY} .agentic-chat-step.is-open .agentic-chat-step-detail`)).not.toBeDisplayed();
  });

  it("keeps a waiting approval when you open its own conversation from history", async function () {
    await newConversation();
    await useGateway([tool("write", { path: "E2E-Held.md", content: "held" }), text("Left as it was.")]);
    await submitComposer("Create the held note");
    await waitForApproval();

    await $('[aria-label="Conversation history"]').click();
    await $(".agentic-chat-session-list").waitForExist();
    await $(".agentic-chat-session-search").setValue("held note");
    await $(".agentic-chat-session-row .agentic-chat-session-main").click();

    await expectUserSees('[data-ac="approval"]');
    await stopFromComposer();
    await waitForIdle();
  });

  it("shows an attached note on the message and under the answer", async function () {
    await newConversation();
    await browser.executeObsidian(async ({ app }) => {
      await app.vault.create("E2E-Attached.md", "attached text");
    });
    await useGateway([text("It says attached text.")]);
    await $('[data-ac="composer-input"]').setValue("@E2E-Attac");
    await browser.waitUntil(async () => (await browser.execute(() => document.body.innerText.includes("E2E-Attached.md"))) === true);
    await browser.keys("Enter");
    await ask("what does it say", "It says attached text.");

    await expectUserSees(".agentic-chat-user-attachments");
    const chip = '.agentic-chat-source-chip[title="E2E-Attached.md"]';
    await expectUserSees(chip);
  });

  it("names the attached note again on the message Ask again sends", async function () {
    await newConversation();
    await browser.executeObsidian(async ({ app }) => {
      await app.vault.create("E2E-Again.md", "asked again");
    });
    await useGateway([text("First reading."), text("Second reading.")]);
    await $('[data-ac="composer-input"]').setValue("@E2E-Agai");
    await browser.waitUntil(async () => (await browser.execute(() => document.body.innerText.includes("E2E-Again.md"))) === true);
    await browser.keys("Enter");
    await ask("what does it say", "First reading.");

    await $('[aria-label="Ask again"]').click();
    await waitForTranscript("Second reading.");
    await waitForIdle();
    const labels = () => browser.execute(() => Array.from(document.querySelectorAll('[data-ac="user-message"]'), (message) => message.querySelector(".agentic-chat-user-attachments")?.textContent ?? ""));
    expect(await labels()).toEqual(["Attached: E2E-Again.md", "Attached: E2E-Again.md"]);
  });

  it("attaches a note whose name has a # and keeps the words typed after it (chaos rg2 2026-12-19)", async function () {
    await newConversation();
    await browser.executeObsidian(async ({ app }) => {
      await app.vault.create("E2E-n#2.md", "hash name text");
    });
    await useGateway([text("It says hash name text.")]);
    await $('[data-ac="composer-input"]').setValue("@E2E-n#2.md quote it");
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelector(".agentic-chat-autocomplete")?.textContent?.includes("E2E-n#2.md") ?? false)) === true);
    await browser.keys("Enter");
    await browser.waitUntil(async () => (await $('[data-ac="composer-input"]').getValue()).trim() === "quote it", {
      timeoutMsg: "the words after the note name did not stay in the composer",
    });
    await browser.keys("Enter");
    await waitForTranscript("It says hash name text.");
    await waitForIdle();
    await expectUserSees('.agentic-chat-source-chip[title="E2E-n#2.md"]');
  });

  it("brings back a new tab whose first turn still waits for approval when the plugin reloads", async function () {
    await newConversation();
    await useGateway([text("First tab answer."), tool("write", { path: "E2E-First-Turn.md", content: "x" }), text("After.")]);
    await ask("A first tab question", "First tab answer.");
    await $('button[aria-label="New tab"]').click();
    await submitComposer("Write the first turn note");
    await waitForApproval();
    const before = await openTabs();
    expect(before.paths).toHaveLength(2);

    await reloadPlugin();

    // The tabs fill in one by one, and the active one is chosen last: wait for the whole state.
    await browser.waitUntil(async () => JSON.stringify(await openTabs()) === JSON.stringify(before), {
      timeout: 10_000,
      timeoutMsg: `the waiting tab did not come back: ${JSON.stringify(await openTabs())}`,
    });
    await waitForTranscript("Write the first turn note");
    // Leave one tab open for the next test.
    await browser.executeObsidian(({ app }, viewType) => {
      const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as { chatTabs: { closeTab(index: number): void; activeIndexValue: number } };
      view.chatTabs.closeTab(view.chatTabs.activeIndexValue);
    }, VIEW);
  });

  it("opens a conversation from history in a new tab, and brings the tabs back after a reload", async function () {
    await useGateway([text("Answer about apples."), text("Answer about pears.")]);
    await ask("Tell me about apples", "Answer about apples.");
    const apples = (await openTabs()).paths[0];
    await newConversation();
    await ask("Tell me about pears", "Answer about pears.");
    const pears = (await openTabs()).paths[0];
    expect(pears).not.toBe(apples);

    await submitComposer("/sessions");
    await $(".agentic-chat-session-list").waitForExist();
    await $(".agentic-chat-session-search").setValue("apples");
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll(".agentic-chat-session-row").length)) === 1);
    await $(".agentic-chat-session-row .agentic-chat-session-main").click();
    await waitForTranscript("Answer about apples.");

    await expectUserSees('[data-ac="tab"]:nth-of-type(2).is-active');
    expect(await openTabs()).toEqual({ paths: [pears, apples], active: 1 });

    await reloadPlugin();

    // A tab is there before its conversation loads: wait until both have their file.
    await browser.waitUntil(async () => (await openTabs()).paths.filter(Boolean).length === 2, {
      timeout: 10_000,
      timeoutMsg: "the tabs did not come back with their conversations",
    });
    // The active tab is chosen last.
    await expectUserSees('[data-ac="tab"]:nth-of-type(2).is-active');
    expect(await openTabs()).toEqual({ paths: [pears, apples], active: 1 });
    await waitForTranscript("Answer about apples.");
  });
});
