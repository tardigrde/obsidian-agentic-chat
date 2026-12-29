import { browser, expect, $, $$ } from "@wdio/globals";
import { afterEach, describe, it } from "mocha";
import { held, text, tool, tools, type FakeGateway } from "../../support/fake-gateway";
import { allowApproval, dismissOpenApproval, submitComposer, waitForApproval, waitForIdle, waitForTranscript } from "../support/chat";
import { addTab, selectTab } from "../support/tabs";
import { readTranscriptOrder } from "../support/transcript-order";
import { expectUserSees } from "../support/visible";
import { closeGateway, useGateway } from "../support/wire";

/** #837: what the chat shows while it happens is what it shows when it is drawn again. */
describe("the chat as it happens and as it is drawn again", () => {
  let gateway: FakeGateway;

  /** Draw the first tab's chat again, as a user does: away to another tab and back. */
  async function redraw(): Promise<void> {
    await addTab();
    await selectTab(0);
  }

  afterEach(async () => {
    await closeGateway();
    // One tab for the next test.
    await browser.execute(() => {
      for (const close of Array.from(document.querySelectorAll<HTMLElement>('[data-ac="tab-close"]')).slice(1)) close.click();
    });
  });

  it("keeps a message sent mid-turn between the steps before and after it", async () => {
    gateway = await useGateway([held(tool("read", { path: "first.md" })), tool("read", { path: "second.md" }), text("Both read.")]);
    await submitComposer("read them");
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 10_000 });
    // Enter sends it into the running turn; the button would queue it for after.
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("and be brief");
    await browser.keys("Enter");
    gateway.release();
    await waitForTranscript("Both read.", 30_000);
    await waitForIdle();

    const live = await readTranscriptOrder();
    expect(live.map((token) => token.split(":")[0])).toEqual(["user", "step", "user", "step", "text"]);
    await redraw();
    expect(await readTranscriptOrder()).toEqual(live);
  });

  it("puts the answer below a message sent after a redraw mid-turn", async () => {
    // The write waits for approval with the read's result already in: a redraw here awaits the next answer.
    const calls = [
      { name: "read", args: { path: "first.md" } },
      { name: "write", args: { path: "after-redraw.md", content: "x" } },
    ];
    gateway = await useGateway([tools(calls), text("Both done.")]);
    await submitComposer("do both");
    await waitForApproval();
    await redraw();
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("and be brief");
    await browser.keys("Enter");
    await allowApproval();
    await waitForTranscript("Both done.", 30_000);
    await waitForIdle();

    const live = await readTranscriptOrder();
    await redraw();
    expect(await readTranscriptOrder()).toEqual(live);
  });

  it("keeps one row per call when a redraw comes while the first call waits for approval", async () => {
    const calls = [
      { name: "write", args: { path: "row-one.md", content: "x" } },
      { name: "write", args: { path: "row-two.md", content: "x" } },
    ];
    gateway = await useGateway([tools(calls), text("Both written.")]);
    await submitComposer("write both");
    await waitForApproval();
    await redraw();
    // The second call's card takes the first's place at once: wait for it, not for no card.
    await $('[data-ac="approval-allow"]').click();
    await browser.waitUntil(async () => (await $('[data-ac="approval"]:not(.is-resolved)').getText()).includes("row-two.md"), { timeout: 10_000 });
    await allowApproval();
    await waitForTranscript("Both written.", 30_000);
    await waitForIdle();
    await expect($$('[data-ac="step"]')).toBeElementsArrayOfSize(2);
  });

  it("stops saying a question waits once it is answered", async () => {
    gateway = await useGateway([tool("ask_user", { question: "Which plan?", choices: ["Plan A", "Plan B"] }), text("Noted.")]);
    await submitComposer("ask me");
    const choice = await $("button.agentic-chat-ask-choice=Plan A");
    await choice.waitForDisplayed({ timeout: 10_000 });
    await choice.click();
    await waitForTranscript("Noted.", 30_000);
    await waitForIdle();
    await expect($(".agentic-chat-step-ask-user")).not.toExist();
  });

  it("leaves another tab's approval wait off the status line", async () => {
    gateway = await useGateway([held(text("Slow answer.")), tool("write", { path: "status-line.md", content: "x" }), text("Not written.")]);
    // The other tab runs a turn too: an idle one would clear the status line by itself.
    await addTab();
    await submitComposer("take your time");
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 10_000 });
    await gateway.waitForRequests(1);
    await selectTab(0);
    await submitComposer("write it");
    await waitForApproval();
    await expectUserSees('[data-ac="status"]');
    await selectTab(1);
    expect(await $('[data-ac="status"]').getText()).not.toContain("Waiting for your approval");
    gateway.release();
    await waitForIdle(30_000);
    await selectTab(0);
    await dismissOpenApproval();
    await waitForIdle(30_000);
  });

  it("names an attached selection the same way after a redraw", async () => {
    gateway = await useGateway([text("Seen.")]);
    await browser.executeObsidian(async ({ app }) => {
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
        attachSelectionFromMenu: (text: string, path: string, lines: { from: number; to: number }) => void;
      };
      view.attachSelectionFromMenu("picked words", "Welcome.md", { from: 2, to: 4 });
    });
    await submitComposer("summarize it");
    await waitForTranscript("Seen.", 30_000);
    await waitForIdle();
    await expectUserSees(".agentic-chat-user-attachments");
    const label = await $(".agentic-chat-user-attachments").getText();
    await redraw();
    expect(await $(".agentic-chat-user-attachments").getText()).toBe(label);
  });
});
