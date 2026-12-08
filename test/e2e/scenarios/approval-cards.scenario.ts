import { $, browser } from "@wdio/globals";
import { allowApproval, PENDING_APPROVAL, sendPrompt, waitForApproval, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** What the approval card shows before a change, and the keys that answer it. */

/** The text of the open card, as the user reads it. */
async function cardText(): Promise<string> {
  await waitForApproval(30_000);
  return await browser.execute((selector) => (document.querySelector<HTMLElement>(selector)?.innerText ?? "").replace(/\s+/g, " "), PENDING_APPROVAL);
}

function mustShow(card: string, ...parts: string[]): void {
  for (const part of parts) if (!card.includes(part)) throw new Error(`the card does not show ${JSON.stringify(part)}; it shows ${JSON.stringify(card)}`);
}

export const editCardShowsDiff: Scenario = {
  id: "APPR-edit-card-diff",
  claims: ["APPR-2"],
  phone: true,
  vault: { "Scenario/Doc.md": "line one\nline two\nline three\n" },
  turns: [tool("edit", { path: "Scenario/Doc.md", edits: [{ oldText: "line two", newText: "line TWO" }] }, { id: "call_d1" }), text("Edited.")],
  act: async () => {
    await sendPrompt("fix line two");
    // The exact removed and added lines, with a count.
    mustShow(await cardText(), "Edit Scenario/Doc.md", "+1 −1", "line two", "line TWO");
    await allowApproval();
    await waitForTranscript("Edited.", 30_000);
  },
  expect: {
    sees: ["Edited."],
    vault: { changed: { "Scenario/Doc.md": "line one\nline TWO\nline three\n" } },
    session: { toolResults: { call_d1: { isError: false } } },
    wire: { requests: 2 },
  },
};

export const deleteCardSaysTrash: Scenario = {
  id: "APPR-delete-card-trash",
  claims: ["APPR-3"],
  vault: { "Scenario/Old.md": "old" },
  turns: [tool("delete", { path: "Scenario/Old.md" }, { id: "call_t1" }), text("Moved.")],
  act: async () => {
    await sendPrompt("delete the old note");
    mustShow(await cardText(), "Move Scenario/Old.md to trash");
    await allowApproval();
    await waitForTranscript("Moved.", 30_000);
  },
  expect: {
    sees: ["Moved."],
    vault: { removed: ["Scenario/Old.md"] },
    session: { toolResults: { call_t1: { isError: false } } },
    wire: { requests: 2 },
  },
};

export const renameCardShowsPaths: Scenario = {
  id: "APPR-rename-card-paths",
  claims: ["APPR-3"],
  vault: { "Scenario/Before.md": "same body" },
  turns: [tool("rename", { path: "Scenario/Before.md", newPath: "Scenario/After.md" }, { id: "call_n1" }), text("Renamed.")],
  act: async () => {
    await sendPrompt("rename the note");
    mustShow(await cardText(), "Rename Scenario/Before.md → Scenario/After.md");
    await allowApproval();
    await waitForTranscript("Renamed.", 30_000);
  },
  expect: {
    sees: ["Renamed."],
    vault: { created: { "Scenario/After.md": "same body" }, removed: ["Scenario/Before.md"] },
    session: { toolResults: { call_n1: { isError: false } } },
    wire: { requests: 2 },
  },
};

export const enterAllowsEscDenies: Scenario = {
  id: "APPR-keyboard-enter-esc",
  claims: ["APPR-4"],
  vault: {},
  turns: [
    tool("write", { path: "Scenario/Entered.md", content: "enter allowed" }, { id: "call_k1" }),
    text("Allowed by Enter."),
    tool("write", { path: "Scenario/Escaped.md", content: "should not be written" }, { id: "call_k2" }),
    text("Denied by Esc."),
  ],
  act: async () => {
    await sendPrompt("write the first note");
    await waitForApproval(30_000);
    // The card takes focus while the composer is empty: Enter allows.
    await browser.waitUntil(async () => await browser.execute((selector) => document.activeElement === document.querySelector(selector), PENDING_APPROVAL), { timeout: 5_000, timeoutMsg: "the card did not take focus" });
    await browser.keys("Enter");
    await waitForTranscript("Allowed by Enter.", 30_000);
    await sendPrompt("write the second note");
    await waitForApproval(30_000);
    await browser.waitUntil(async () => await browser.execute((selector) => document.activeElement === document.querySelector(selector), PENDING_APPROVAL), { timeout: 5_000, timeoutMsg: "the card did not take focus" });
    // Esc starts the deny; Enter in the reason field confirms it.
    await browser.keys("Escape");
    await browser.waitUntil(async () => (await $(PENDING_APPROVAL).getAttribute("data-ac-state")) === "deny-armed", { timeout: 5_000, timeoutMsg: "Esc did not arm the deny" });
    await browser.keys(["n", "o", "Enter"]);
    await waitForTranscript("Denied by Esc.", 30_000);
  },
  expect: {
    sees: ["Allowed by Enter.", "Denied by Esc."],
    vault: { created: { "Scenario/Entered.md": "enter allowed" } },
    session: { toolResults: { call_k1: { isError: false }, call_k2: { isError: true } } },
    wire: { requests: 4 },
  },
};
