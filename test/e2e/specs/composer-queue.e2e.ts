import { mkdirSync } from "node:fs";
import { browser, expect, $, $$ } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { submitComposer, trashPaths, waitForIdle, waitForTranscript } from "../support/chat";
import { held, text, type FakeGateway } from "../../support/fake-gateway";
import { expectUserSees } from "../support/visible";
import { closeGateway, useGateway } from "../support/wire";

/**
 * U3 #12: the Queue control while a turn runs, in the real app. A queued message
 * is a dashed bubble in the chat, sent in order, one turn each.
 */

const QUEUED = '[data-ac="queued-message"]';

async function queuedTexts(): Promise<string[]> {
  return await browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-ac="queued-message"] .agentic-chat-user-text')).map((el) => el.innerText.trim()),
  );
}

async function userBubbles(): Promise<string[]> {
  return await browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-user")).map((el) => el.innerText.trim()),
  );
}

describe("composer queue", () => {
  let gateway: FakeGateway;

  before(async () => {
    gateway = await useGateway([held(text("Held answer.")), text("Queued answer.")]);
  });

  after(async () => {
    try {
      gateway.release();
    } catch {
      // Nothing was held.
    }
    await closeGateway();
  });

  it("Stop on an empty draft, Queue once the user types; the queued bubble is sent after the turn", async () => {
    await submitComposer("first held prompt");
    // U4: one round button. An empty draft has nothing to queue: it is Stop.
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 5_000 });
    const send = await $('[data-ac="send"]');
    expect(await send.isDisplayed()).toBe(false);
    mkdirSync("logs/pr-u4a-shots", { recursive: true });
    await browser.saveScreenshot("logs/pr-u4a-shots/u4a-stop-empty.png");

    // Type like a user: the same place turns into Queue.
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("follow-up queued prompt");
    await browser.waitUntil(async () => (await send.getAttribute("data-ac-state")) === "queue", {
      timeout: 5_000,
      timeoutMsg: "the round button never turned into Queue after typing",
    });
    expect(await send.isEnabled()).toBe(true);
    expect(await $('[data-ac="stop"]').isDisplayed()).toBe(false);
    await send.click();

    await expectUserSees(QUEUED);
    expect(await queuedTexts()).toEqual(["follow-up queued prompt"]);
    expect(await browser.execute(() => getComputedStyle(document.querySelector('[data-ac="queued-message"]')!).borderTopStyle)).toBe("dashed");
    // The composer is empty again, so Stop is back.
    expect(await input.getValue()).toBe("");
    expect(await $('[data-ac="stop"]').isDisplayed()).toBe(true);
    await browser.saveScreenshot("logs/pr-u4a-shots/queued-bubble.png");

    gateway.release();
    await waitForTranscript("Queued answer.", 10_000);
    await waitForIdle();
    expect(gateway.chatRequests).toHaveLength(2);
    // The queued draft is what the second request carried.
    expect(JSON.stringify(gateway.chatRequests[1]?.body)).toContain("follow-up queued prompt");
    const bubbles = await userBubbles();
    expect(bubbles).toHaveLength(2);
    expect(bubbles[1]).toContain("follow-up queued prompt");
    expect(await $(QUEUED).isExisting()).toBe(false);
  });

  it("shows a sent message while the turn still prepares", async () => {
    gateway = await useGateway([text("Prepared answer.")]);
    // Preparing connects to every MCP server: hold it, as a slow server would.
    await browser.executeObsidian(({ app }) => {
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
        service: { runtimeResources: { reload(signal?: AbortSignal): Promise<unknown> } };
      };
      const resources = view.service.runtimeResources;
      const reload = resources.reload.bind(resources);
      resources.reload = async (signal) => {
        await new Promise<void>((resolve) => ((window as unknown as { releaseReload: () => void }).releaseReload = resolve));
        resources.reload = reload;
        return await reload(signal);
      };
    });
    await submitComposer("slow to prepare");
    await expectUserSees(".agentic-chat-user");
    expect((await userBubbles()).filter((bubble) => bubble.includes("slow to prepare"))).toHaveLength(1);
    expect(gateway.chatRequests).toHaveLength(0);
    await browser.execute(() => (window as unknown as { releaseReload: () => void }).releaseReload());
    await waitForTranscript("Prepared answer.", 10_000);
    await waitForIdle();
    expect((await userBubbles()).filter((bubble) => bubble.includes("slow to prepare"))).toHaveLength(1);
  });

  it("sends three queued messages in order, one turn each", async () => {
    gateway = await useGateway([held(text("Answer 0.")), held(text("Answer 1.")), text("Answer 2."), text("Answer 3.")]);
    await submitComposer("start");
    await gateway.waitForRequests(1);
    await queue("message one");
    await queue("message two");
    await queue("message three");
    expect(await queuedTexts()).toEqual(["message one", "message two", "message three"]);
    gateway.release();
    await gateway.waitForRequests(2);
    // The first one is a sent message now, above the two that still wait.
    await browser.waitUntil(async () => (await queuedTexts()).join() === "message two,message three", { timeout: 5_000 });
    const below = await browser.execute(() => {
      const sent = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-user")).at(-1)!.getBoundingClientRect();
      return document.querySelector('[data-ac="queued-message"]')!.getBoundingClientRect().top >= sent.bottom;
    });
    expect(below).toBe(true);
    gateway.release();
    await waitForTranscript("Answer 3.", 15_000);
    await waitForIdle();
    expect(await userBubbles()).toEqual(["start", "message one", "message two", "message three"]);
    expect(gateway.chatRequests).toHaveLength(4);
  });

  it("the pencil puts a queued message back in the composer, and the X deletes it", async () => {
    gateway = await useGateway([held(text("Answer to start.")), text("Must not run.")]);
    await submitComposer("start");
    await gateway.waitForRequests(1);
    await queue("edit me");
    await queue("delete me");
    const input = await $('[data-ac="composer-input"]');
    await (await $('[data-ac="queued-edit"]')).click();
    expect(await input.getValue()).toBe("edit me");
    expect(await queuedTexts()).toEqual(["delete me"]);
    await (await $('[data-ac="queued-delete"]')).click();
    expect(await queuedTexts()).toEqual([]);
    expect(await input.getValue()).toBe("edit me");
    gateway.release();
    await waitForIdle();
    expect(gateway.chatRequests).toHaveLength(1);
    expect(await userBubbles()).toEqual(["start"]);
  });

  it("after Stop, no queued message is sent and the texts go back to the composer", async () => {
    gateway = await useGateway([held(text("Never shown.")), text("Must not run.")]);
    await submitComposer("start");
    await gateway.waitForRequests(1);
    await queue("message one");
    await queue("message two");
    await $('[data-ac="stop"]').click();
    await waitForIdle();
    expect(await $('[data-ac="composer-input"]').getValue()).toBe("message one\n\nmessage two");
    expect(await $(QUEUED).isExisting()).toBe(false);
    expect(gateway.chatRequests).toHaveLength(1);
  });

  it("shows the slash menu while a turn runs, and Enter queues the command with no error", async () => {
    gateway = await useGateway([held(text("Third held answer."))], { newConversation: false });
    await submitComposer("third held prompt");
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 5_000 });
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("/hel");
    await browser.waitUntil(async () => await browser.execute(() => document.body.innerText.includes("/help")), { timeout: 5_000 });
    await input.setValue("/help ");
    await browser.keys("Enter");

    await expectUserSees(QUEUED);
    expect(await browser.execute(() => document.body.innerText.includes("Wait for the agent"))).toBe(false);
    gateway.release();
    await waitForIdle();
    await browser.waitUntil(async () => (await input.getValue()) === "", { timeout: 5_000 });
    expect(gateway.chatRequests).toHaveLength(1);
  });

  it("runs a queued slash command as a command and never sends it to the model", async () => {
    gateway = await useGateway([held(text("Second held answer."))], { newConversation: false });
    await submitComposer("second held prompt");
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 5_000 });
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("/nosuchcommand");
    const send = await $('[data-ac="send"]');
    await browser.waitUntil(async () => (await send.getAttribute("data-ac-state")) === "queue", { timeout: 5_000 });
    await send.click();
    await gateway.waitForRequests(1);

    gateway.release();
    await waitForTranscript("is not a command or a skill", 10_000);
    await waitForIdle();
    expect(gateway.chatRequests).toHaveLength(1);
    expect(JSON.stringify(gateway.chatRequests[0]?.body)).not.toContain("/nosuchcommand");
    expect((await userBubbles()).some((text) => text.includes("/nosuchcommand"))).toBe(false);
  });

  it("the attach button opens the note list while a message is queued", async () => {
    gateway = await useGateway([held(text("Held for attach.")), text("Attach answer.")], { newConversation: false });
    await submitComposer("attach queue prompt");
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 5_000 });
    await queue("see this");
    await $('button[aria-label="Attach a note (@)"]').click();
    await expectUserSees(".agentic-chat-autocomplete-item");
    await browser.keys("Escape");
    gateway.release();
    await waitForIdle(10_000);
  });
});

async function typeInComposer(value: string): Promise<void> {
  const input = await $('[data-ac="composer-input"]');
  await input.click();
  await input.setValue(value);
}

async function queue(value: string): Promise<void> {
  await typeInComposer(value);
  const send = await $('[data-ac="send"]');
  await browser.waitUntil(async () => (await send.getAttribute("data-ac-state")) === "queue", { timeout: 5_000 });
  await send.click();
}

const ATTACHED = "E2E-Polish-Attach.md";

async function textOf(selector: string): Promise<string> {
  return await browser.execute(
    (sel) => Array.from(document.querySelectorAll<HTMLElement>(sel)).map((el) => el.innerText.trim()).join("|"),
    selector,
  );
}

describe("composer polish", () => {
  let wire: FakeGateway;

  after(async () => {
    try {
      wire.release();
    } catch {
      // Nothing was held.
    }
    await closeGateway();
    await trashPaths([ATTACHED]);
  });

  it("Enter runs the highlighted slash command; Tab only completes", async () => {
    wire = await useGateway([]);
    await typeInComposer("/he");
    await $(".agentic-chat-autocomplete").waitForDisplayed({ timeout: 3_000 });
    await browser.keys("Tab");
    // getValue keeps the trailing space; toHaveValue trims it.
    expect(await $('[data-ac="composer-input"]').getValue()).toBe("/help ");
    await typeInComposer("/he");
    await $(".agentic-chat-autocomplete").waitForDisplayed({ timeout: 3_000 });
    await browser.keys("Enter");
    await waitForTranscript("start a new conversation");
    await expect($('[data-ac="composer-input"]')).toHaveValue("");
    expect(wire.chatRequests).toHaveLength(0);
  });

  it("clears an attached chip when the message is sent", async () => {
    wire = await useGateway([text("Read it.")]);
    await browser.executeObsidian(async ({ app }, path) => {
      const file = app.vault.getAbstractFileByPath(path) ?? (await app.vault.create(path, "body"));
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
        attachVaultEntryFromMenu: (entry: unknown) => void;
      };
      view.attachVaultEntryFromMenu(file);
    }, ATTACHED);
    await expect($(".agentic-chat-chip-label")).toExist();
    await submitComposer("summarize it");
    await waitForTranscript("Read it.");
    await waitForIdle();
    await expect($(".agentic-chat-chip-label")).not.toExist();
    expect(await textOf('[data-ac="user-message"]')).toContain("Attached:");
    // The attachment went to the model with the message.
    expect(JSON.stringify(wire.chatRequests[0]?.body)).toContain(ATTACHED);
  });

  it("sends a message queued while an earlier queued message runs", async () => {
    wire = await useGateway([held(text("First answer.")), held(text("Second answer.")), text("Third answer.")]);
    await submitComposer("first");
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 5_000 });
    await queue("second");
    wire.release();
    await wire.waitForRequests(2);
    await queue("third");
    wire.release();
    await waitForTranscript("Third answer.", 15_000);
    await waitForIdle();
    await expect($(QUEUED)).not.toExist();
    expect(wire.chatRequests).toHaveLength(3);
  });

  it("A01-M24/A06-M11: clicking the just-sent bubble edits it and restores its attachment chip", async () => {
    wire = await useGateway([text("Read it again.")]);
    await browser.executeObsidian(async ({ app }, path) => {
      const file = app.vault.getAbstractFileByPath(path) ?? (await app.vault.create(path, "body"));
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
        attachVaultEntryFromMenu: (entry: unknown) => void;
      };
      view.attachVaultEntryFromMenu(file);
    }, ATTACHED);
    await expect($(".agentic-chat-chip-label")).toExist();
    await submitComposer("summarize it again");
    await waitForTranscript("Read it again.");
    await waitForIdle();
    const bubbles = await $$('[data-ac="user-message"]');
    await bubbles[bubbles.length - 1].click();
    await expect($('[data-ac="composer-input"]')).toHaveValue("summarize it again");
    await expectUserSees(".agentic-chat-chip-label");
    expect(await $(".agentic-chat-chip-label").getText()).toContain(ATTACHED);
    await browser.keys("Escape");
  });
});
