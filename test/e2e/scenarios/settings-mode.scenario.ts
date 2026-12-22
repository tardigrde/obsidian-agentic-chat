import { browser } from "@wdio/globals";
import { denyApproval, openChat, sendPrompt, submitComposer, waitForApproval, waitForTranscript, waitForRestoredTabs } from "../support/chat";
import { setAgentMode, type Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** The Safe/YOLO switch is shared by every tab and is never saved: a reload starts Safe. */

async function modeLabel(): Promise<string> {
  return await browser.execute(() => document.querySelector<HTMLElement>(".agentic-chat-mode-label")?.innerText.trim() ?? "");
}

async function waitForMode(label: string): Promise<void> {
  await browser.waitUntil(async () => (await modeLabel()) === label, { timeout: 5_000, timeoutMsg: `the mode switch never showed ${label}` });
}

export const modeAppliesEverywhereAndIsNotSaved: Scenario = {
  id: "SET-mode-not-saved",
  claims: ["SET-10"],
  vault: {},
  turns: [
    tool("write", { path: "Scenario/YoloOne.md", content: "one" }, { id: "call_m1" }),
    text("One written."),
    tool("write", { path: "Scenario/YoloTwo.md", content: "two" }, { id: "call_m2" }),
    text("Two written."),
    tool("write", { path: "Scenario/Safe.md", content: "three" }, { id: "call_m3" }),
    text("Three handled."),
  ],
  act: async () => {
    await setAgentMode("yolo");
    await waitForMode("YOLO");
    // YOLO: the write runs with no approval card.
    await sendPrompt("write one");
    await waitForTranscript("One written.", 30_000);
    // A second tab shares the one switch: it shows YOLO without setting it again.
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length)) >= 2, { timeout: 5_000, timeoutMsg: "the second tab did not open" });
    await waitForMode("YOLO");
    await submitComposer("write two");
    await waitForTranscript("Two written.", 30_000);
    // The mode is in memory only, never in the saved settings.
    const stored = await browser.executeObsidian(async ({ app }) => {
      const settings = (app as unknown as { plugins: { plugins: Record<string, { settings: Record<string, unknown> }> } }).plugins.plugins["agentic-chat"].settings;
      return JSON.parse(JSON.stringify(settings)) as Record<string, unknown>;
    });
    if ("mode" in stored) throw new Error("the permission mode was saved as a setting");
    if (JSON.stringify(stored).includes('"yolo"')) throw new Error("a saved setting holds the value yolo");
    // A plugin reload starts Safe again: the same write now asks.
    await browser.executeObsidian(async ({ app }) => {
      const plugins = (app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins;
      await plugins.disablePlugin("agentic-chat");
      await plugins.enablePlugin("agentic-chat");
    });
    await openChat();
    // The view restores its tabs after it opens; a send before that is stopped by the restore.
    // The restored answer shows while the restore still runs, so wait for the restore to end too.
    await waitForTranscript("Two written.", 30_000);
    await waitForRestoredTabs();
    await waitForMode("Safe");
    await submitComposer("write three");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("Three handled.", 30_000);
  },
  expect: {
    // The reload redraws the active tab only: its own turns plus the denied one.
    sees: ["Two written.", "Three handled."],
    // One and two were written without a card; three was denied and never written.
    vault: { created: { "Scenario/YoloOne.md": "one", "Scenario/YoloTwo.md": "two" } },
    session: { toolResults: { call_m3: { isError: true } } },
    wire: { requests: 6 },
  },
};
