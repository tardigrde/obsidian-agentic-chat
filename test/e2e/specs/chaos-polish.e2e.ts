import { mkdirSync } from "node:fs";
import { $, $$, browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import {
  configureScriptedPlugin,
  confirmSessionDelete,
  denyApproval,
  openChat,
  submitComposer,
  trashPaths,
  waitForApproval,
  waitForIdle,
  waitForTranscript,
} from "../support/chat";
import {
  clearScriptedTurns,
  installScriptedTurns,
  releaseScriptedTurns,
  scriptedCallCount,
  textTurn,
  toolTurn,
} from "../support/scripted-stream";

/** The last polish before v1.0.0 (chaos findings), in the real app. */

const SHOTS = "logs/pr-pv-shots";
const ATTACHED = "E2E-Polish-Attach.md";

async function shot(name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await browser.saveScreenshot(`${SHOTS}/${name}.png`);
}

async function text(selector: string): Promise<string> {
  return await browser.execute(
    (sel) => Array.from(document.querySelectorAll<HTMLElement>(sel)).map((el) => el.innerText.trim()).join("|"),
    selector,
  );
}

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

describe("chaos polish", () => {
  before(async () => {
    await installScriptedTurns([]);
    await configureScriptedPlugin();
    await openChat();
  });

  after(async () => {
    await releaseScriptedTurns();
    await clearScriptedTurns();
    await trashPaths([ATTACHED]);
  });

  it("says a path outside the vault is not allowed, and does not count the denial as failed", async () => {
    await installScriptedTurns([
      toolTurn("outside", "call-outside", "write", { path: "../outside.md", content: "x" }),
      textTurn("after deny", "Not written."),
    ]);
    await submitComposer("write outside the vault");
    await waitForApproval();
    await expect($(".agentic-chat-approval-blocked")).toHaveText(expect.stringContaining("This path is not allowed"));
    await expect($('[data-ac="approval-allow"]')).toBeDisabled();
    await expect($('[data-ac="approval-always"]')).toBeDisabled();
    await shot("path-not-allowed");
    await denyApproval("outside the vault");
    await waitForTranscript("Not written.");
    await waitForIdle();
    expect(await text(".agentic-chat-activity-fail")).not.toContain("failed");
    await shot("denied-not-failed");
  });

  it("Enter runs the highlighted slash command; Tab only completes", async () => {
    await submitComposer("/new");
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
  });

  it("clears an attached chip when the message is sent", async () => {
    await submitComposer("/new");
    await installScriptedTurns([textTurn("attached", "Read it.")]);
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
    expect(await text('[data-ac="user-message"]')).toContain("Attached:");
    await shot("chip-cleared");
  });

  it("sends a message queued while an earlier queued message runs", async () => {
    await submitComposer("/new");
    await installScriptedTurns([
      textTurn("first", "First answer.", { hold: true }),
      textTurn("second", "Second answer.", { delayMs: 4_000 }),
      textTurn("third", "Third answer."),
    ]);
    await submitComposer("first");
    await $('[data-ac="stop"]').waitForDisplayed({ timeout: 5_000 });
    await queue("second");
    await releaseScriptedTurns();
    await browser.waitUntil(async () => (await scriptedCallCount()) === 2, { timeout: 5_000 });
    await queue("third");
    await waitForTranscript("Third answer.", 15_000);
    await waitForIdle();
    await expect($(".agentic-chat-chip.is-pending")).not.toExist();
  });

  // The phone-width half of this is in mobile-viewport.e2e.ts.
  it("asks before it deletes a conversation", async () => {
    await submitComposer("/new");
    await submitComposer("/sessions");
    await $(".agentic-chat-session-list").waitForExist();
    const before = await $$(".agentic-chat-session-row").length;
    await $(".agentic-chat-session-row .agentic-chat-session-delete").click();
    await expect($("//div[contains(@class,'modal-title')][normalize-space()='Delete conversation?']")).toExist();
    expect(await $$(".agentic-chat-session-row").length).toBe(before);
    await shot("delete-confirm");
    await confirmSessionDelete();
    await browser.waitUntil(async () => (await $$(".agentic-chat-session-row").length) === before - 1, { timeout: 5_000 });
    await browser.keys("Escape");
  });
});
