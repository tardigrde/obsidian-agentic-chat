import { $, browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { submitComposer, transcriptText, waitForIdle, waitForTranscript } from "../support/chat";
import {
  clickConfirmModalButton,
  clickSettingButton,
  closeAgenticChatSettings,
  openAgenticChatSettings,
  readAgenticChatSettings,
  readSecret,
  readSettingPlaceholder,
  readSettingSelect,
  readSettingText,
  readStoredData,
  selectSettingsTab,
  setSettingSelect,
  setSettingText,
  waitForAgenticChatSetting,
  waitForSetting,
} from "../support/settings-ui";
import { pickSuggestion, suggestionTexts } from "../support/suggest";
import { expectUserSees } from "../support/visible";
import { closeGateway, useGateway } from "../support/wire";
import { text, type FakeGateway } from "../../support/fake-gateway";

/**
 * Model profiles in the real app (#673). One fake gateway plays two servers:
 * the first setup is on `/v1` with `wire-key`, the "Work" profile on `/api/v1`
 * with its own key. What reached which path with which key is the proof.
 */

const WORK_KEY = "sk-work-e2e";
const PILL = '[data-ac="model-pill"]';
let gateway: FakeGateway;
let workId = "";

type Profiles = Record<string, { name?: string; model?: string }>;

async function profileIdByName(name: string): Promise<string> {
  const settings = await readAgenticChatSettings<{ profiles: Profiles }>();
  return Object.entries(settings.profiles).find(([, profile]) => profile.name === name)?.[0] ?? "";
}

const sent = (): string[] => gateway.chatRequests.map((request) => `${request.path} ${request.headers.authorization} ${String(request.body?.model)}`);
const HOME_REQUEST = "/v1/chat/completions Bearer wire-key fake-model";
const WORK_REQUEST = `/api/v1/chat/completions Bearer ${WORK_KEY} work-model`;

async function pillText(): Promise<string> {
  return (await $(PILL).getText()).trim();
}

async function selectTab(index: number): Promise<void> {
  await browser.execute((at) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[at]?.click(), index);
  await browser.waitUntil(
    async () => await browser.execute((at) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[at]?.getAttribute("aria-selected") === "true", index),
    { timeout: 5_000, timeoutMsg: `tab ${index} did not become active` },
  );
}

async function send(prompt: string, answer: string): Promise<void> {
  await submitComposer(prompt);
  await waitForTranscript(answer, 30_000);
  await waitForIdle();
}

async function resetProfiles(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: Record<string, unknown>; saveSettings: () => Promise<void> }> } }).plugins.plugins["agentic-chat"];
    plugin.settings.profiles = {};
    plugin.settings.defaultProfile = "";
    await plugin.saveSettings();
  });
}

describe("model profiles (#673)", function () {
  this.timeout(90_000);

  before(async function () {
    gateway = await useGateway([text("home one"), text("work one"), text("home two"), text("work default"), text("back home")]);
  });

  after(async function () {
    await closeAgenticChatSettings().catch(() => undefined);
    await resetProfiles();
    await closeGateway();
  });

  it("adds, names, duplicates and deletes a profile in Settings; its key is only in secret storage", async function () {
    const home = (await readAgenticChatSettings<{ openaiCompatibleBaseUrl: string }>()).openaiCompatibleBaseUrl;
    await openAgenticChatSettings();
    await selectSettingsTab("Models");
    // The setups from before the update are there as profiles; the used one is the default.
    expect(await readSettingSelect("Default profile")).toBe("openai-compatible");
    await clickSettingButton("Edit profile", "Add profile");
    await pickSuggestion("OpenAI-compatible", { anyWindow: true });
    await browser.waitUntil(async () => (await readSettingText("Profile name")) === "New profile", { timeout: 5_000, timeoutMsg: "the new profile is not shown" });

    await setSettingText("Profile name", "Work");
    await browser.waitUntil(async () => (await profileIdByName("Work")) !== "", { timeout: 5_000, timeoutMsg: "the name was not saved" });
    workId = await profileIdByName("Work");
    await setSettingText("Base URL", home.replace(/\/v1$/, "/api/v1"));
    await setSettingText("API key", WORK_KEY);
    await setSettingText("Model", "work-model");
    await waitForAgenticChatSetting((settings) => (settings as unknown as { profiles: Profiles }).profiles[workId]?.model === "work-model", "the profile's model was not saved");

    expect(await readSecret(`agentic-chat-profile-${workId}-api-key`)).toBe(WORK_KEY);
    expect(JSON.stringify(await readStoredData())).not.toContain(WORK_KEY);
    // The first setup did not change.
    expect(await readAgenticChatSettings()).toMatchObject({ openaiCompatibleBaseUrl: home, openaiCompatibleModel: "fake-model", openaiCompatibleApiKey: "wire-key" });

    await clickSettingButton("Manage profile", "Duplicate");
    await browser.waitUntil(async () => (await readSettingText("Profile name")) === "Work copy", { timeout: 5_000, timeoutMsg: "the copy is not shown" });
    expect(await readSettingText("Model")).toBe("work-model");
    expect(await readSettingPlaceholder("API key")).not.toBe("••••••••");
    const copyId = await profileIdByName("Work copy");
    expect(copyId).not.toBe("");
    await clickSettingButton("Manage profile", "Delete");
    await clickConfirmModalButton("Delete profile");
    await browser.waitUntil(async () => (await profileIdByName("Work copy")) === "", { timeout: 5_000, timeoutMsg: "the copy was not deleted" });
    expect(await profileIdByName("Work")).toBe(workId);
    await closeAgenticChatSettings();
  });

  it("switches one chat to another profile from the model pill; the other chat stays", async function () {
    await send("first", "home one");
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length)) === 2, { timeout: 5_000 });
    await selectTab(1);

    await $(PILL).click();
    await expectUserSees(".prompt .suggestion-item");
    expect((await suggestionTexts())[0]).toMatch(/^Switch profile… · now OpenAI-compatible/);
    await pickSuggestion("Switch profile…");
    await browser.waitUntil(async () => (await suggestionTexts()).some((row) => row.startsWith("Work")), { timeout: 5_000, timeoutMsg: "the profiles are not listed" });
    expect((await suggestionTexts()).find((row) => row.startsWith("OpenAI-compatible"))).toMatch(/default.*this chat/);
    await pickSuggestion("Work");
    await browser.waitUntil(async () => (await pillText()) === "work-model", { timeout: 5_000, timeoutMsg: "the pill does not show the profile's model" });
    await send("second", "work one");

    await selectTab(0);
    expect(await pillText()).toBe("fake-model");
    await send("third", "home two");
    expect(sent()).toEqual([HOME_REQUEST, WORK_REQUEST, HOME_REQUEST]);
  });

  it("starts new chats with the default profile, and does not move the open ones", async function () {
    await openAgenticChatSettings();
    await selectSettingsTab("Models");
    await setSettingSelect("Default profile", workId);
    await waitForAgenticChatSetting((settings) => (settings as unknown as { defaultProfile: string }).defaultProfile === workId, "the default was not saved");
    await waitForSetting("Base URL");
    await closeAgenticChatSettings();
    expect(await pillText()).toBe("fake-model");
    await submitComposer("/new");
    await browser.waitUntil(async () => (await pillText()) === "work-model", { timeout: 5_000, timeoutMsg: "the new chat does not use the default profile" });
    await send("fourth", "work default");
    expect(sent().at(-1)).toBe(WORK_REQUEST);
  });

  it("keeps a chat readable when its profile is deleted, sends nothing, and asks for another profile", async function () {
    await openAgenticChatSettings();
    await selectSettingsTab("Models");
    await setSettingSelect("Default profile", "openai-compatible");
    await setSettingSelect("Edit profile", workId);
    await browser.waitUntil(async () => (await readSettingText("Profile name")) === "Work", { timeout: 5_000 });
    await clickSettingButton("Manage profile", "Delete");
    await clickConfirmModalButton("Delete profile");
    await browser.waitUntil(async () => (await profileIdByName("Work")) === "", { timeout: 5_000 });
    expect(await readSecret(`agentic-chat-profile-${workId}-api-key`, 0)).toBe("");
    await closeAgenticChatSettings();

    const before = gateway.chatRequests.length;
    await browser.waitUntil(async () => (await pillText()) === "Pick a profile", { timeout: 5_000, timeoutMsg: "the pill does not say that the profile is lost" });
    expect(await transcriptText()).toContain("work default");
    await submitComposer("my unsent words");
    await expectUserSees(".prompt .suggestion-item");
    expect(await transcriptText()).toContain("model profile no longer exists");
    expect(await $('[data-ac="composer-card"] textarea').getValue()).toBe("my unsent words");
    expect(gateway.chatRequests).toHaveLength(before);

    await pickSuggestion("OpenAI-compatible");
    await browser.waitUntil(async () => (await pillText()) === "fake-model", { timeout: 5_000 });
    await send("my unsent words", "back home");
    expect(sent().at(-1)).toBe(HOME_REQUEST);
  });
});
