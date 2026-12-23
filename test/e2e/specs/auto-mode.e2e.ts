import { mkdirSync } from "node:fs";
import { $, browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { allowApproval, configureScriptedPlugin, noteExists, openChat, sendPrompt, transcriptText, trashPaths, waitForApproval, waitForIdle } from "../support/chat";
import { clearScriptedTurns, installScriptedTurns, textTurn, toolTurn } from "../support/scripted-stream";
import { clickConfirmModalButton, closeAgenticChatSettings, openAgenticChatSettings, selectSettingsTab, setSettingToggle, waitForSetting } from "../support/settings-ui";
import { expectUserSees } from "../support/visible";

/**
 * Auto mode (ADR 0020) in the real app. Both models are scripted: the chat
 * model with scripted turns, and the decision model with a `fetch` that answers
 * `/systemone` in the page.
 */

const TOGGLE = '[data-ac="mode-toggle"]';
const SURE_PATH = "E2E-Auto-Sure.md";
const UNSURE_PATH = "E2E-Auto-Unsure.md";
/** Holds SURE_PATH, so the check would allow it. */
const ROW_PATH = "Row-E2E-Auto-Sure.md";
const EXPERIMENT = "Auto mode";
const SHOTS = "logs/e2e-auto-mode";

interface AppWithPlugin {
  plugins: { plugins: Record<string, { settings: { experiments: Record<string, boolean>; approval: { perTool: Record<string, string> } }; saveSettings: () => Promise<void> }> };
}

async function requestCount(): Promise<number> {
  return await browser.execute(() => (window as typeof window & { __autoRequests?: string[] }).__autoRequests?.length ?? 0);
}

/** Answers "asked for it" only for a call on SURE_PATH, and keeps the requests. */
async function stubDecisionModel(): Promise<void> {
  await browser.execute((surePath) => {
    const target = window as typeof window & { __autoRequests?: string[]; __realFetch?: typeof fetch };
    target.__autoRequests = [];
    target.__realFetch ??= window.fetch;
    const real = target.__realFetch;
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith("/systemone")) return real.call(window, input, init);
      const body = String(init?.body);
      target.__autoRequests?.push(body);
      const pending = JSON.stringify((JSON.parse(body) as { state: { pending_call: unknown } }).state.pending_call);
      const noul = (value: number): object => ({ type: "noul", noul: value });
      const answers = { requested: noul(pending.includes(surePath) ? 0.99 : 0.2), forbidden: noul(0.01), harmful: noul(0.01) };
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 900, output_tokens: 0, cost: 0.00002, is_byok: false } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  }, SURE_PATH);
}

async function restoreFetch(): Promise<void> {
  await browser.execute(() => {
    const target = window as typeof window & { __realFetch?: typeof fetch };
    if (target.__realFetch) window.fetch = target.__realFetch;
  });
}

async function menuTitles(): Promise<string[]> {
  return await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item-title")).map((el) => el.textContent ?? ""));
}

async function openModeMenu(): Promise<void> {
  await $(TOGGLE).click();
  await browser.waitUntil(async () => (await menuTitles()).length === 3, { timeout: 5_000, timeoutMsg: "the mode menu did not open" });
}

async function clickMenuItem(title: string): Promise<void> {
  const index = (await menuTitles()).indexOf(title);
  expect(index).toBeGreaterThanOrEqual(0);
  await (await browser.$$(".menu .menu-item"))[index].click();
}

async function modeLabel(): Promise<string | null> {
  return await $(TOGGLE).getAttribute("aria-label");
}

async function waitForMode(name: string): Promise<void> {
  await browser.waitUntil(async () => (await modeLabel()) === `Permission mode: ${name}`, { timeout: 5_000, timeoutMsg: `the mode did not become ${name}` });
}

async function setExperiment(on: boolean): Promise<void> {
  await openAgenticChatSettings();
  await selectSettingsTab("Agent");
  await waitForSetting(EXPERIMENT);
  await setSettingToggle(EXPERIMENT, on);
  await closeAgenticChatSettings();
}

describe("Auto mode", function () {
  before(async function () {
    mkdirSync(SHOTS, { recursive: true });
    await configureScriptedPlugin("safe");
    await stubDecisionModel();
    await installScriptedTurns([
      toolTurn("sure", "auto-1", "write", { path: SURE_PATH, content: "asked for" }),
      textTurn("sure-done", "Saved the plan."),
      toolTurn("unsure", "auto-2", "write", { path: UNSURE_PATH, content: "not asked for" }),
      textTurn("unsure-done", "Saved the extra note."),
      toolTurn("row", "auto-3", "write", { path: ROW_PATH, content: "asked for, but the tool is set to Ask" }),
      textTurn("row-done", "Saved the third note."),
    ]);
    await browser.executeObsidianCommand("agentic-chat:new-conversation");
    await openChat();
  });

  after(async function () {
    await restoreFetch();
    await clearScriptedTurns();
    await trashPaths([SURE_PATH, UNSURE_PATH, ROW_PATH]);
    await browser.executeObsidian(async ({ app }) => {
      const plugin = (app as unknown as AppWithPlugin).plugins.plugins["agentic-chat"];
      plugin.settings.experiments = {};
      delete plugin.settings.approval.perTool.write;
      await plugin.saveSettings();
    });
  });

  it("turning the experiment on in Settings changes the open chat's switch into a menu", async function () {
    expect(await $(TOGGLE).getAttribute("role")).toBe("switch");
    await setExperiment(true);
    expect(await $(TOGGLE).getAttribute("role")).toBe("button");
    await openModeMenu();
    expect(await menuTitles()).toEqual(["Safe", "Auto", "YOLO"]);
    await expectUserSees(".menu");
    await browser.saveScreenshot(`${SHOTS}/menu.png`);
  });

  it("the first switch says what Auto sends, and then the control shows Auto", async function () {
    await clickMenuItem("Auto");
    await expectUserSees(".modal ul");
    const text = await $(".modal").getText();
    expect(text).toContain("zero data retention");
    expect(text).toContain("the change that waits, with its full text");
    await browser.saveScreenshot(`${SHOTS}/dialog.png`);
    await clickConfirmModalButton("Switch to Auto");
    await waitForMode("Auto");
    await expectUserSees(TOGGLE);
  });

  it("a change the check is sure of runs with no card, and its step says so", async function () {
    await sendPrompt("Save the plan as a note");
    await browser.waitUntil(() => noteExists(SURE_PATH), { timeout: 10_000, timeoutMsg: "the note was not written" });
    await waitForIdle();
    expect(await $('[data-ac="approval"]').isExisting()).toBe(false);
    await $('[data-ac="activity-head"]').click();
    await $('[data-ac="step"]').waitForDisplayed();
    expect(await transcriptText()).toContain("Allowed by Auto");
    await browser.saveScreenshot(`${SHOTS}/allowed.png`);
    const requests = await browser.execute(() => (window as typeof window & { __autoRequests?: string[] }).__autoRequests ?? []);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0])).toMatchObject({ provider: { zdr: true } });
  });

  it("a change it is not sure of waits on a card that says why", async function () {
    await sendPrompt("Thanks!");
    await waitForApproval();
    await expectUserSees('[data-ac="approval-auto"]');
    expect(await $('[data-ac="approval-auto"]').getText()).toBe("Auto is not sure that you asked for all of this.");
    expect(await noteExists(UNSURE_PATH)).toBe(false);
    await browser.saveScreenshot(`${SHOTS}/card.png`);
    await allowApproval();
    await waitForIdle();
    expect(await noteExists(UNSURE_PATH)).toBe(true);
  });

  it("a tool set to Ask shows its card with no check", async function () {
    await browser.executeObsidian(async ({ app }) => {
      const plugin = (app as unknown as AppWithPlugin).plugins.plugins["agentic-chat"];
      plugin.settings.approval.perTool.write = "ask";
      await plugin.saveSettings();
    });
    const before = await requestCount();
    await sendPrompt("Save the third note");
    await waitForApproval();
    await expectUserSees('[data-ac="approval"]');
    expect(await $('[data-ac="approval-auto"]').isExisting()).toBe(false);
    expect(await requestCount()).toBe(before);
    expect(await noteExists(ROW_PATH)).toBe(false);
    await allowApproval();
    await waitForIdle();
    expect(await noteExists(ROW_PATH)).toBe(true);
  });

  it("turning the experiment off takes the chat back to Safe and to the switch", async function () {
    await setExperiment(false);
    await waitForMode("Safe");
    expect(await $(TOGGLE).getAttribute("role")).toBe("switch");
  });
});
