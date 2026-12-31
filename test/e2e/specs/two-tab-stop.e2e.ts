import { browser, expect, $ } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { held, text, type FakeGateway } from "../../support/fake-gateway";
import { submitComposer as sendPrompt } from "../support/chat";
import { closeGateway, useGateway } from "../support/wire";

async function selectTab(index: number): Promise<void> {
  await browser.execute((target) => {
    document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.click();
  }, index);
  await browser.waitUntil(
    async () =>
      await browser.execute((target) => {
        return document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.classList.contains("is-active");
      }, index),
    { timeout: 2_000 },
  );
}

async function waitForComposerIdle(): Promise<void> {
  await browser.waitUntil(async () => (await $('[data-ac="send"]').getAttribute("data-ac-state")) === "send", {
    timeout: 10_000,
    timeoutMsg: "the composer did not become idle",
  });
}

/** True while the tab's agent is streaming. */
async function streamStates(): Promise<boolean[]> {
  return await browser.executeObsidian(async ({ app }) => {
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
      tabs: Array<{ service: { isStreaming: () => boolean } }>;
    };
    return view.tabs.map((tab) => tab.service.isStreaming());
  });
}

/** The tab service's persisted conversation, as text. */
async function tabTranscript(index: number): Promise<string> {
  return await browser.executeObsidian(async ({ app }, target) => {
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
      tabs: Array<{ service: { getMessages: () => unknown[] } }>;
    };
    return JSON.stringify(view.tabs[target]?.service.getMessages() ?? []);
  }, index);
}

async function abortTab(index: number): Promise<void> {
  await browser.executeObsidian(async ({ app }, target) => {
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as {
      tabs: Array<{ service: { abort: () => void } }>;
    };
    view.tabs[target]?.service.abort();
  }, index);
}

describe("two-tab Stop", function () {
  let gateway: FakeGateway;

  before(async function () {
    gateway = await useGateway([held(text("Tab one finished")), held(text("Tab two should stop"))]);
  });

  it("stopping one tab does not abort the other tab's turn", async function () {
    await selectTab(0);
    await waitForComposerIdle();
    await sendPrompt("start tab one slow turn");
    const tabOneStop = await $('[data-ac="stop"]');
    await tabOneStop.waitForDisplayed({ timeout: 5_000, timeoutMsg: "tab one never started streaming" });
    // Tab one's request takes the first turn; tab two's request takes the next.
    await gateway.waitForRequests(1);

    // Create the second tab after tab one's request is in flight, so tab two asks second.
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(
      async () =>
        ((await browser.execute(
          () => document.querySelectorAll<HTMLElement>('[data-ac="tab"]').length,
        )) as unknown as number) >= 2,
      { timeout: 5_000 },
    );
    await selectTab(1);
    await waitForComposerIdle();
    await sendPrompt("start tab two slow turn");

    await browser.waitUntil(
      async () => {
        const states = await streamStates();
        return states[0] === true && states[1] === true;
      },
      { timeout: 5_000, timeoutMsg: "both tabs did not have a turn in flight" },
    );

    // A turn counts as in flight before its request leaves: a Stop then sends none.
    await gateway.waitForRequests(2);

    const stop = await $('[data-ac="stop"]');
    await stop.waitForDisplayed({ timeout: 5_000 });
    await stop.click();

    // Both turns are held. Stop must end tab two only.
    await browser.waitUntil(
      async () => {
        const states = await streamStates();
        return states[0] === true && states[1] === false;
      },
      { timeout: 5_000, timeoutMsg: "Stop did not end tab two alone" },
    );

    // Release both held answers: tab one's lands, the stopped tab's does not.
    gateway.release(1);
    try {
      gateway.release(2);
    } catch {
      // The stopped tab's request was closed by the abort.
    }
    await selectTab(0);
    await browser.waitUntil(
      async () => (await tabTranscript(0)).includes("Tab one finished"),
      { timeout: 15_000, timeoutMsg: "the untouched tab's turn did not finish" },
    );
    expect(await tabTranscript(1)).not.toContain("Tab two should stop");

    // Leave no stream running for the next spec.
    await abortTab(0);
    await browser.waitUntil(
      async () => {
        const states = await streamStates();
        return states[0] === false;
      },
      { timeout: 10_000, timeoutMsg: "tab one did not settle after cleanup" },
    );
  });

  after(async function () {
    await closeGateway();
  });
});
