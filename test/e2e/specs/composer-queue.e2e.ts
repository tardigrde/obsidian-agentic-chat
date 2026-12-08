import { mkdirSync } from "node:fs";
import { browser, expect, $ } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { submitComposer, waitForIdle, waitForTranscript } from "../support/chat";
import { held, text, type FakeGateway } from "../../support/fake-gateway";
import { closeGateway, useGateway } from "../support/wire";

/**
 * U3 #12: the Queue control while a turn runs, in the real app. The owner saw
 * no queued chip and no queued send; an empty draft gave no hint at all.
 */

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

  it("Stop on an empty draft, Queue once the user types; the chip sends the draft after the turn", async () => {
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

    const chip = await $(".agentic-chat-chip.is-pending");
    await chip.waitForDisplayed({ timeout: 3_000, timeoutMsg: "the queued chip never became visible" });
    expect(await chip.getText()).toContain("follow-up queued prompt");

    gateway.release();
    await waitForTranscript("Queued answer.", 10_000);
    await waitForIdle();
    expect(gateway.chatRequests).toHaveLength(2);
    // The queued draft is what the second request carried.
    expect(JSON.stringify(gateway.chatRequests[1]?.body)).toContain("follow-up queued prompt");
    const bubbles = await userBubbles();
    expect(bubbles).toHaveLength(2);
    expect(bubbles[1]).toContain("follow-up queued prompt");
    expect(await $(".agentic-chat-chip.is-pending").isExisting()).toBe(false);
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
});
