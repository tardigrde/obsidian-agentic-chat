import { $, browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { submitComposer, waitForIdle, waitForTranscript } from "../support/chat";
import { text, type FakeGateway } from "../../support/fake-gateway";
import { closeGateway, useGateway } from "../support/wire";

/**
 * A typo such as `/sesions` is not a command or a skill. It shows a hint and
 * never reaches the model. Text that only starts with a slash, such as a path,
 * still goes to the model.
 */
describe("unknown slash command", function () {
  let gateway: FakeGateway;

  before(async function () {
    // One reply on the wire. If the typo reached the model, the gateway would record a request for it.
    gateway = await useGateway([text("The model got the path.")], { approval: "allow" });
  });

  after(async function () {
    await closeGateway();
  });

  it("shows a hint for an unknown command and does not send it to the model", async function () {
    await submitComposer("/sesions clear");
    await waitForTranscript("Unknown command");
    await expect($('[data-ac="messages"]')).toHaveText(/is not a command or a skill/);
    await expect($('[data-ac="messages"]')).not.toHaveText(/The model got the path/);
    if (process.env.AGENTIC_CHAT_SCREENSHOT_DIR) {
      await browser.saveScreenshot(`${process.env.AGENTIC_CHAT_SCREENSHOT_DIR}/unknown-command.png`);
    }

    expect(gateway.chatRequests).toHaveLength(0);

    await submitComposer("/home/me/notes.md what is in it?");
    await waitForTranscript("The model got the path.");
    await waitForIdle();
    expect(gateway.chatRequests).toHaveLength(1);
    expect(JSON.stringify(gateway.chatRequests[0]?.body)).toContain("/home/me/notes.md");
  });
});
