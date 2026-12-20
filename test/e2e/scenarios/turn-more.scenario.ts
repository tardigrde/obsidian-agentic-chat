import { allowApproval, sendPrompt, stopFromComposer, waitForApproval, waitForTranscript } from "../support/chat";
import { attachNote, openNote, waitForActiveNote, type Scenario } from "../support/scenario";
import { expectUserSees } from "../support/visible";
import { fail, hang, text, tool } from "../../support/fake-gateway";
import { browser } from "@wdio/globals";

/** Turns that go wrong, turns with several steps, and the context a turn carries. */

export const gatewayRefuses: Scenario = {
  id: "TURN-gateway-error",
  claims: [],
  phone: true,
  vault: { "Scenario/Keep.md": "keep" },
  turns: [fail(401, JSON.stringify({ error: { message: "Incorrect API key provided" } }))],
  act: async () => {
    await sendPrompt("hello");
    await waitForTranscript("401", 30_000);
  },
  expect: {
    sees: ["401"],
    vault: {},
    // A bad key is not retried: one request, then the error shows.
    wire: { requests: 1 },
  },
};

export const readThenWrite: Scenario = {
  id: "TURN-read-then-write",
  claims: [],
  vault: { "Scenario/Source.md": "Quarterly goal: 40 percent growth." },
  turns: [
    tool("read", { path: "Scenario/Source.md" }, { id: "call_rw1" }),
    tool("write", { path: "Scenario/Summary.md", content: "Goal: 40 percent growth." }, { id: "call_rw2" }),
    text("Summary written."),
  ],
  act: async () => {
    await sendPrompt("summarize the source into Summary.md");
    await waitForApproval(30_000);
    await allowApproval();
    await waitForTranscript("Summary written.", 30_000);
  },
  expect: {
    sees: ["Summary written."],
    vault: { created: { "Scenario/Summary.md": "Goal: 40 percent growth." } },
    session: {
      roles: ["user", "assistant", "toolResult", "assistant", "toolResult", "assistant"],
      toolResults: { call_rw1: { isError: false }, call_rw2: { isError: false } },
    },
    // The third request carries both tool results: the model saw the note text, then the write result.
    wire: { requests: 3, bodyContains: [{ request: 1, text: "40 percent growth" }, { request: 2, text: "call_rw2" }] },
  },
};

export const secondTurnKeepsHistory: Scenario = {
  id: "TURN-second-turn-history",
  claims: [],
  turns: [text("The first answer is blue."), text("It was blue.")],
  act: async () => {
    await sendPrompt("what colour?");
    await waitForTranscript("The first answer is blue.", 30_000);
    await sendPrompt("what did you say?");
    await waitForTranscript("It was blue.", 30_000);
  },
  expect: {
    sees: ["The first answer is blue.", "It was blue."],
    vault: {},
    session: { roles: ["user", "assistant", "user", "assistant"] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "The first answer is blue." }] },
  },
};

export const manyAttachments: Scenario = {
  id: "TURN-many-attachments",
  claims: [],
  phone: true,
  vault: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`Scenario/Note ${i}.md`, `note ${i}`])),
  turns: [text("Read them.")],
  act: async () => {
    for (let i = 0; i < 11; i += 1) await attachNote(`Scenario/Note ${i}.md`);
    // The user sees the warning before the send (A01-M17).
    await expectUserSees(".agentic-chat-chips-warning");
    await sendPrompt("summarize");
    await waitForTranscript("Read them.", 30_000);
  },
  expect: { sees: ["Read them."], vault: {}, wire: { requests: 1 } },
};

export const stopDuringHungRequest: Scenario = {
  id: "TURN-stop-hung-request",
  claims: ["TURN-11"],
  vault: {},
  turns: [hang()],
  act: async () => {
    await sendPrompt("hello");
    // The request is in flight and never answers: Stop must end the turn.
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state"))) === "stop", {
      timeout: 15_000,
      timeoutMsg: "the turn never showed Stop",
    });
    await stopFromComposer();
  },
  expect: {
    vault: {},
    // The turn ends as stopped (not as an error), and it was not retried after Stop.
    session: { roles: ["user", "assistant"], stopReasons: ["aborted"] },
    wire: { requests: 1 },
  },
};

export const activeNotePointer: Scenario = {
  id: "CTX-active-note-pointer",
  claims: ["OPEN-4", "SUB-6"],
  vault: { "Scenario/Active.md": "ACTIVE-BODY-5512 text of the open note" },
  turns: [text("I see the note.")],
  act: async () => {
    await openNote("Scenario/Active.md");
    await waitForActiveNote("Scenario/Active.md");
    await sendPrompt("what am I looking at?");
    await waitForTranscript("I see the note.", 30_000);
  },
  expect: {
    sees: ["I see the note."],
    vault: {},
    // The model is told which note is open, but the text of the note is not sent until it is read or attached.
    wire: { requests: 1, bodyContains: [{ request: 0, text: "Scenario/Active.md" }], bodyAbsent: ["ACTIVE-BODY-5512"] },
  },
};

export const attachedNoteSentInFull: Scenario = {
  id: "CTX-attached-note-in-full",
  claims: ["SUB-7"],
  vault: { "Scenario/Attached.md": "ATTACHED-BODY-8841 the whole text" },
  turns: [text("I read the attachment.")],
  act: async () => {
    await attachNote("Scenario/Attached.md");
    await sendPrompt("summarize this");
    await waitForTranscript("I read the attachment.", 30_000);
  },
  expect: {
    sees: ["I read the attachment."],
    vault: {},
    wire: { requests: 1, bodyContains: [{ request: 0, text: "ATTACHED-BODY-8841 the whole text" }] },
  },
};

export const privateActiveNote: Scenario = {
  id: "PRIV-active-note-not-named",
  claims: ["OPEN-5"],
  vault: { "Scenario/Private/Open.md": "PRIVATE-OPEN-3390 hidden text" },
  ignoredGlobs: "Scenario/Private/*",
  turns: [text("I cannot see a note.")],
  act: async () => {
    await openNote("Scenario/Private/Open.md");
    await sendPrompt("what am I looking at?");
    await waitForTranscript("I cannot see a note.", 30_000);
  },
  expect: {
    sees: ["I cannot see a note."],
    vault: {},
    // A private note open in the editor is not named to the model, and its text is not sent.
    wire: { requests: 1, bodyAbsent: ["Scenario/Private/Open.md", "PRIVATE-OPEN-3390"] },
    session: { absent: ["PRIVATE-OPEN-3390", "Scenario/Private/Open.md"] },
  },
};

export const privateAttachment: Scenario = {
  id: "PRIV-attachment-withheld",
  claims: ["SUB-8"],
  vault: { "Scenario/Private/Attached.md": "PRIVATE-ATTACH-6602 hidden text" },
  ignoredGlobs: "Scenario/Private/*",
  turns: [text("There was nothing to read.")],
  act: async () => {
    await attachNote("Scenario/Private/Attached.md");
    await sendPrompt("summarize this");
    await waitForTranscript("There was nothing to read.", 30_000);
  },
  expect: {
    sees: ["There was nothing to read."],
    vault: {},
    wire: { requests: 1, bodyAbsent: ["PRIVATE-ATTACH-6602"] },
    session: { absent: ["PRIVATE-ATTACH-6602"] },
  },
};

export const privateWriteRefused: Scenario = {
  id: "PRIV-write-refused",
  claims: [],
  vault: { "Scenario/Private/Existing.md": "PRIVATE-EXISTING-1180" },
  ignoredGlobs: "Scenario/Private/*",
  turns: [tool("write", { path: "Scenario/Private/Existing.md", content: "overwritten" }, { id: "call_pw1" }), text("I cannot change that note.")],
  act: async () => {
    await sendPrompt("overwrite the private note");
    await waitForTranscript("I cannot change that note.", 30_000);
  },
  expect: {
    sees: ["I cannot change that note."],
    // The note is untouched, no card asked to change it, and its text never reached the model.
    vault: {},
    session: { toolResults: { call_pw1: { isError: true } } },
    wire: { requests: 2, bodyAbsent: ["PRIVATE-EXISTING-1180"] },
  },
};
