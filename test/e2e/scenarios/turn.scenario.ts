import { browser } from "@wdio/globals";
import { sendPrompt, waitForTranscript } from "../support/chat";
import { attachNote, type Scenario } from "../support/scenario";
import { held, text, tool } from "../../support/fake-gateway";

/** A plain turn that reads a note: the text reaches the model, and nothing in the vault changes. */

export const readThenAnswer: Scenario = {
  id: "TURN-read-then-answer",
  phone: true,
  claims: [],
  vault: { "Scenario/Plan.md": "# Plan\nShip on Friday." },
  turns: [tool("read", { path: "Scenario/Plan.md" }, { id: "call_p1" }), text("The plan is to ship on Friday.")],
  act: async () => {
    await sendPrompt("what is the plan?");
    await waitForTranscript("The plan is to ship on Friday.", 30_000);
  },
  expect: {
    sees: ["The plan is to ship on Friday."],
    vault: {},
    session: { roles: ["user", "assistant", "toolResult", "assistant"], toolResults: { call_p1: { isError: false } }, contains: ["Ship on Friday."] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "Ship on Friday." }] },
  },
};

export const askUserChoice: Scenario = {
  id: "TURN-ask-user-choice",
  claims: ["TURN-6"],
  vault: {},
  turns: [tool("ask_user", { question: "Which folder should I use?", choices: ["Notes", "Archive"] }, { id: "call_ask1" }), text("Filed the note in Archive.")],
  act: async () => {
    await sendPrompt("file this note");
    await browser.waitUntil(async () => await browser.execute(() => document.querySelector('[data-ac="ask-user"]') !== null), {
      timeout: 15_000,
      timeoutMsg: "the ask_user card never showed",
    });
    const choices = await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-ask-choice")).map((el) => el.innerText.trim()));
    if (JSON.stringify(choices) !== JSON.stringify(["Notes", "Archive"])) throw new Error(`the card shows the choices ${JSON.stringify(choices)}, expected Notes and Archive`);
    await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-ask-choice")).find((el) => el.innerText.trim() === "Archive")?.click());
    await waitForTranscript("Filed the note in Archive.", 30_000);
    if (await browser.execute(() => document.querySelector('[data-ac="ask-user"]') !== null)) throw new Error("the answered question card is still in the transcript");
  },
  expect: {
    sees: ["Filed the note in Archive."],
    notSees: ["Waiting for your answer."],
    vault: {},
    session: { roles: ["user", "assistant", "toolResult", "assistant"], toolResults: { call_ask1: { isError: false } } },
    // The model got the choice as the tool result, not the raw question again.
    wire: { requests: 2, bodyContains: [{ request: 1, text: "User answered: Archive" }] },
  },
};

// A 1x1 PNG: enough for Obsidian to resolve and render it.
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const IMAGE_PATH = "turn8-pic.png";

export const imagesInlineAndAttached: Scenario = {
  id: "TURN-images-inline-and-attached",
  claims: ["TURN-8"],
  vault: {},
  // One embed by name and one vault-relative Markdown image: both must render.
  turns: [text("Here is the image: ![[turn8-pic.png]] and ![pic](turn8-pic.png)")],
  act: async () => {
    await browser.executeObsidian(async ({ app }, args) => {
      const binary = Uint8Array.from(atob(args.base64), (char) => char.charCodeAt(0));
      await app.vault.createBinary(args.path, binary.buffer);
    }, { path: IMAGE_PATH, base64: PNG_BASE64 });
    await attachNote(IMAGE_PATH);
    await sendPrompt("what is in this picture?");
    await waitForTranscript("Here is the image", 30_000);
    await browser.waitUntil(
      async () =>
        (await browser.execute(() =>
          Array.from(document.querySelectorAll<HTMLImageElement>(".agentic-chat-assistant img.agentic-chat-image")).filter((img) => img.complete && img.naturalWidth > 0).length,
        )) >= 2,
      { timeout: 15_000, timeoutMsg: "the reply did not show both vault images inline" },
    );
    const attached = await browser.execute(() => {
      const img = document.querySelector<HTMLElement>(".agentic-chat-user img.agentic-chat-user-image.is-openable");
      img?.click();
      return img !== null;
    });
    if (!attached) throw new Error("the attached image has no openable thumbnail");
    await browser.waitUntil(
      async () => await browser.executeObsidian(({ app }, path) => (app.workspace.getMostRecentLeaf()?.view as { file?: { path: string } } | undefined)?.file?.path === path, IMAGE_PATH),
      { timeout: 10_000, timeoutMsg: "clicking the thumbnail did not open the image" },
    );
  },
  cleanup: async () => {
    await browser.executeObsidian(async ({ app }, path) => {
      const file = app.vault.getAbstractFileByPath(path);
      if (file) await app.vault.delete(file, true);
    }, IMAGE_PATH);
  },
  expect: {
    sees: ["Here is the image"],
    vault: {},
    session: { roles: ["user", "assistant"] },
    wire: { requests: 1 },
  },
};

export const clearingQueuedDraftCancels: Scenario = {
  id: "TURN-clear-queued-draft-cancels",
  claims: ["TURN-10"],
  vault: {},
  turns: [held(text("First answer.")), text("The cleared draft must not run.")],
  act: async (gateway) => {
    await sendPrompt("first question");
    await gateway.waitForRequests(1);
    const input = await browser.$('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("queued draft to clear");
    await browser.waitUntil(async () => (await browser.$('[data-ac="send"]').getAttribute("data-ac-state")) === "queue", {
      timeout: 5_000,
      timeoutMsg: "the send button never became Queue while the turn ran",
    });
    await (await browser.$('[data-ac="send"]')).click();
    await (await browser.$(".agentic-chat-chip.is-pending")).waitForDisplayed({ timeout: 5_000, timeoutMsg: "the queued draft never showed as a chip" });
    // The user clears the text with the keyboard: the queued draft is cancelled, not sent at turn end.
    await input.click();
    // Select all without a shortcut: Ctrl+A only moves to the line start on macOS.
    await browser.execute(() => document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]')?.select());
    await browser.keys("Backspace");
    await (await browser.$(".agentic-chat-chip.is-pending")).waitForExist({ reverse: true, timeout: 5_000, timeoutMsg: "the queue chip stayed after the draft was cleared" });
    gateway.release();
    await waitForTranscript("First answer.", 30_000);
  },
  expect: {
    sees: ["First answer."],
    notSees: ["queued draft to clear", "The cleared draft must not run."],
    vault: {},
    session: { roles: ["user", "assistant"] },
    // One request only: the cancelled draft never started a second turn.
    wire: { requests: 1 },
  },
};
