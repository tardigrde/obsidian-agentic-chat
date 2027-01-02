import { browser, expect, $, $$ } from "@wdio/globals";
import { afterEach, describe, it } from "mocha";
import { held, text, tool, tools, type FakeGateway } from "../../support/fake-gateway";
import { allowApproval, dismissOpenApproval, openChat, submitComposer, waitForApproval, waitForIdle, waitForTranscript } from "../support/chat";
import { attachNote } from "../support/scenario";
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

  it("shows a slash message that was edited and sent again as the short command, before and after", async () => {
    const command = "/agent explorer List the notes";
    gateway = await useGateway([text("First answer."), text("Second answer.")]);
    await submitComposer(command);
    await waitForTranscript("First answer.", 30_000);
    await waitForIdle();
    // A message drawn from the saved chat opens with its full prompt.
    await redraw();
    await $('[data-ac="user-message"]').click();
    await browser.waitUntil(async () => (await $('[data-ac="composer-input"]').getValue()).startsWith("Use the subagent tool"), { timeout: 5_000 });
    await browser.keys("Enter");
    await waitForTranscript("Second answer.", 30_000);
    await waitForIdle();

    await expectUserSees('[data-ac="user-message"]');
    await expect($('[data-ac="user-message"]')).toHaveText(command);
    await redraw();
    await expect($('[data-ac="user-message"]')).toHaveText(command);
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

  it("shows a call a reload cut off the same way when opened and drawn again (#850)", async () => {
    gateway = await useGateway([tool("read", { path: "cut-off.md" }), text("Read.")]);
    await submitComposer("write then reload");
    await waitForTranscript("Read.", 30_000);
    await waitForIdle(30_000);
    await browser.executeObsidian(async ({ app }) => {
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
        activeTab?: { service: { getSessionInfo(): { path?: string } | undefined } };
      };
      const sessionFile = view?.activeTab?.service.getSessionInfo()?.path;
      const plugins = (app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins;
      await plugins.disablePlugin("agentic-chat");
      // As after a crash: only this test's active session file is cut off before its toolResult.
      const dir = `${app.vault.configDir}/plugins/agentic-chat/sessions`;
      const targets = sessionFile ? [sessionFile] : (await app.vault.adapter.list(dir)).files;
      for (const file of targets) {
        const lines = (await app.vault.adapter.read(file)).split("\n");
        const cut = lines.findIndex((line) => line.includes('"role":"toolResult"'));
        if (cut >= 0) await app.vault.adapter.write(file, `${lines.slice(0, cut).join("\n")}\n`);
      }
      await plugins.enablePlugin("agentic-chat");
    });
    await openChat();
    await waitForTranscript("write then reload", 30_000);
    // Open it from the history, after another chat: that draws from the loaded messages.
    await browser.executeObsidian(async ({ app }) => {
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { startNewConversation(): Promise<void> };
      await view.startNewConversation();
    });
    await submitComposer("/sessions");
    await $(".agentic-chat-session-row*=write then reload").click();
    await waitForTranscript("write then reload", 30_000);
    const row = async (): Promise<string> => (await $$('[data-ac="step"]').map((step) => step.getProperty("textContent"))).join("|");
    const opened = await row();
    expect(opened).not.toContain("did not finish");
    await redraw();
    await expectUserSees('[data-ac="activity"]');
    expect(await row()).toBe(opened);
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

  it("names an attached picture in the redrawn message too (#837)", async () => {
    await browser.executeObsidian(async ({ app }) => {
      const binary = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), (char) => char.charCodeAt(0));
      await app.vault.createBinary("redraw-pic.png", binary.buffer);
    });
    gateway = await useGateway([text("A dot.")]);
    await attachNote("redraw-pic.png");
    await submitComposer("what is this?");
    await waitForTranscript("A dot.", 30_000);
    await waitForIdle();
    const label = async () => $(".agentic-chat-user-attachments").getText();
    expect(await label()).toBe("Attached: redraw-pic.png");
    await redraw();
    await expectUserSees('.agentic-chat-user-attachments');
    expect(await label()).toBe("Attached: redraw-pic.png");
    // And its thumbnail still opens the picture.
    await expectUserSees(".agentic-chat-user img.is-openable");
    // The vault path is kept with the chat only; the provider gets the picture alone.
    expect(JSON.stringify(gateway.chatRequests[0].body)).toContain("data:image/png;base64,");
    const { messages } = gateway.chatRequests[0].body as { messages: unknown[] };
    expect(JSON.stringify(messages.at(-1))).not.toContain('"path"');
  });

});
