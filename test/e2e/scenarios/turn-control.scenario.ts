import { $, browser } from "@wdio/globals";
import { denyApproval, submitComposer, stopFromComposer, waitForApproval, waitForIdle, waitForTranscript } from "../support/chat";
import { attachNote, type Scenario } from "../support/scenario";
import { must, restartPlugin } from "../support/settings-scenario";
import { expectUserSees } from "../support/visible";
import { fail, held, text, tool, tools } from "../../support/fake-gateway";

/** What the user can do while a turn runs, and what the chat says about a wait or a change that did not run. */

const INPUT = '[data-ac="composer-input"]';
const SEND = '[data-ac="send"]';
const STOP = '[data-ac="stop"]';
const PENDING = '[data-ac="queued-message"]';

async function typeDraft(value: string): Promise<void> {
  await $(INPUT).click();
  await $(INPUT).setValue(value);
}

async function waitForSendState(state: string): Promise<void> {
  await browser.waitUntil(async () => (await $(SEND).getAttribute("data-ac-state")) === state, { timeout: 5_000, timeoutMsg: `the round button never became ${state}` });
}

/** The horizontal and vertical center of a control that shows. */
async function centerOf(selector: string): Promise<string> {
  return await browser.execute((sel) => {
    const box = document.querySelector<HTMLElement>(sel)?.getBoundingClientRect();
    return box && box.width > 0 ? `${Math.round(box.left + box.width / 2)},${Math.round(box.top + box.height / 2)}` : "hidden";
  }, selector);
}

export const enterSteers: Scenario = {
  id: "TURN-enter-steers",
  claims: ["TURN-1"],
  vault: { "Scenario/Steer.md": "Steer body." },
  turns: [held(tool("read", { path: "Scenario/Steer.md" }, { id: "call_steer" })), text("Kept it short.")],
  act: async (gateway) => {
    await submitComposer("read the note and tell me all");
    await gateway.waitForRequests(1);
    await typeDraft("keep it to one sentence");
    await browser.keys("Enter");
    await browser.waitUntil(async () => (await $(INPUT).getValue()) === "", { timeout: 5_000, timeoutMsg: "Enter did not take the steering text" });
    must(gateway.chatRequests.length === 1, "the steering text started its own request");
    gateway.release();
    await waitForTranscript("Kept it short.", 30_000);
  },
  expect: {
    sees: ["keep it to one sentence", "Kept it short."],
    // One turn: the text went in after the tool result, before the next request.
    session: { roles: ["user", "assistant", "toolResult", "user", "assistant"] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "keep it to one sentence" }] },
  },
};

export const queueADraft: Scenario = {
  id: "TURN-queue-a-draft",
  claims: ["TURN-2", "TURN-4"],
  turns: [held(text("First done.")), text("Second done.")],
  act: async (gateway) => {
    await submitComposer("first prompt");
    await gateway.waitForRequests(1);
    await expectUserSees(STOP);
    const place = await centerOf(STOP);
    must((await centerOf(SEND)) === "hidden", "an empty draft shows a send button next to Stop");
    await typeDraft("draft before the edit");
    await waitForSendState("queue");
    must((await centerOf(STOP)) === "hidden" && (await centerOf(SEND)) === place, "Queue is not in the place of Stop");
    await $(SEND).click();
    await expectUserSees(PENDING);
    // The pencil puts the text back in the composer; queued again, it is the text sent.
    await $('[data-ac="queued-edit"]').click();
    must((await $('[data-ac="composer-input"]').getValue()) === "draft before the edit", "the pencil did not put the text back");
    await typeDraft("draft after the edit");
    await waitForSendState("queue");
    await $(SEND).click();
    await browser.waitUntil(async () => (await $(PENDING).getText()).includes("draft after the edit"), { timeout: 5_000, timeoutMsg: "the queued bubble does not show the edited text" });
    must(gateway.chatRequests.length === 1, "the queued draft did not wait for the turn");
    gateway.release();
    await waitForTranscript("Second done.", 30_000);
    must(!(await $(PENDING).isExisting()), "the queued bubble is still there after the send");
  },
  expect: {
    sees: ["First done.", "draft after the edit", "Second done."],
    notSees: ["draft before the edit"],
    session: { roles: ["user", "assistant", "user", "assistant"] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "draft after the edit" }, { request: 1, text: "First done." }], bodyAbsent: ["draft before the edit"] },
  },
};

export const slashWaits: Scenario = {
  id: "TURN-slash-command-waits",
  claims: ["TURN-5"],
  turns: [held(text("The turn is over."))],
  act: async (gateway) => {
    await submitComposer("a slow prompt");
    await gateway.waitForRequests(1);
    await typeDraft("/hel");
    await browser.waitUntil(async () => await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-autocomplete-item")).some((item) => item.innerText.trim().startsWith("/help"))), {
      timeout: 5_000,
      timeoutMsg: "the command menu does not show during a turn",
    });
    await expectUserSees(".agentic-chat-autocomplete");
    await browser.keys("Enter");
    await expectUserSees(PENDING);
    must(!(await $('[data-ac="info"]').isExisting()), "the command ran during the turn");
    gateway.release();
    await waitForTranscript("Slash commands", 30_000);
    must(!(await $(PENDING).isExisting()), "the command is still queued after it ran");
  },
  expect: { sees: ["The turn is over.", "Slash commands"], session: { roles: ["user", "assistant"] }, wire: { requests: 1, bodyAbsent: ["/hel"] } },
};

export const chipClears: Scenario = {
  id: "TURN-attached-chip-clears",
  claims: ["TURN-9"],
  vault: { "Scenario/Chip.md": "Chip body." },
  turns: [held(text("Read the attached note."))],
  act: async (gateway) => {
    await attachNote("Scenario/Chip.md");
    await submitComposer("what does it say");
    await gateway.waitForRequests(1);
    // Gone when the message is sent, not when the answer is there.
    await browser.waitUntil(async () => await browser.execute(() => !Array.from(document.querySelectorAll<HTMLElement>('[data-ac="composer"] .agentic-chat-chip-label')).some((label) => label.innerText.includes("Scenario/Chip.md"))), {
      timeout: 5_000,
      timeoutMsg: "the attached note is still in the composer after the send",
    });
    gateway.release();
    await waitForTranscript("Read the attached note.", 30_000);
  },
  expect: { sees: ["Read the attached note."], wire: { requests: 1, bodyContains: [{ request: 0, text: "Chip body." }] } },
};

const ACTIVITY = '[data-ac="activity"]:not(.is-hidden)';

async function lastActivity(): Promise<{ state: string; time: string; status: string; notRun: string }> {
  return await browser.execute((selector) => {
    const block = Array.from(document.querySelectorAll<HTMLElement>(selector)).at(-1);
    const textOf = (part: string) => block?.querySelector<HTMLElement>(part)?.innerText.trim() ?? "";
    return {
      state: block?.getAttribute("data-ac-state") ?? "",
      time: textOf(".agentic-chat-activity-time"),
      status: textOf(".agentic-chat-activity-state"),
      notRun: textOf(".agentic-chat-activity-not-run"),
    };
  }, ACTIVITY);
}

export const waitAndRetry: Scenario = {
  id: "TURN-wait-and-retry",
  claims: ["TURN-14"],
  turns: [held(fail(503, "upstream is down")), held(text("Answered on the second try."))],
  act: async (gateway) => {
    await submitComposer("are you there");
    await gateway.waitForRequests(1);
    await browser.waitUntil(async () => /[1-9]\d*s/.test((await lastActivity()).time), { timeout: 10_000, timeoutMsg: "the chat does not show how long the user has waited" });
    must(!(await lastActivity()).status.includes("retry"), "the first request says that it is a retry");
    gateway.release();
    await gateway.waitForRequests(2, { timeoutMs: 20_000 });
    await browser.waitUntil(async () => /Server error \(503\), retry 1 of \d/.test((await lastActivity()).status), { timeout: 5_000, timeoutMsg: "the chat does not say why and how often it retried" });
    await expectUserSees(`${ACTIVITY} .agentic-chat-activity-state`);
    must(/[1-9]\d*s/.test((await lastActivity()).time), "the waiting time is gone during the retry");
    gateway.release();
    await waitForTranscript("Answered on the second try.", 30_000);
  },
  expect: { sees: ["Answered on the second try."], notSees: ["retry 1 of"], wire: { requests: 2 } },
};

/** The headline of the last activity block: not green, and it counts what did not run. */
async function mustSayNotRun(count: number, why: string): Promise<void> {
  await browser.waitUntil(async () => (await lastActivity()).notRun === `${count} not run`, { timeout: 10_000, timeoutMsg: `${why}: the headline does not say "${count} not run"` });
  const { state } = await lastActivity();
  must(state === "partial", `${why}: the headline state is ${JSON.stringify(state)}, not partial`);
  await expectUserSees(`${ACTIVITY} .agentic-chat-activity-not-run`);
}

export const notRunHeadline: Scenario = {
  id: "TURN-not-run-headline",
  claims: ["TURN-15"],
  turns: [
    tool("write", { path: "Scenario/Denied.md", content: "x" }, { id: "call_denied" }),
    text("Denied, so nothing changed."),
    tools([
      { name: "write", args: { path: "Scenario/Stop1.md", content: "x" }, id: "call_stop1" },
      { name: "write", args: { path: "Scenario/Stop2.md", content: "x" }, id: "call_stop2" },
    ]),
    tool("write", { path: "Scenario/Reloaded.md", content: "x" }, { id: "call_reload" }),
  ],
  act: async () => {
    await submitComposer("write one");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("Denied, so nothing changed.", 30_000);
    await waitForIdle();
    await mustSayNotRun(1, "after a deny");
    await submitComposer("write two");
    await waitForApproval(30_000);
    await stopFromComposer();
    await waitForIdle();
    await mustSayNotRun(2, "after a stop");
    await submitComposer("write another");
    await waitForApproval(30_000);
    await restartPlugin();
    await waitForTranscript("Denied, so nothing changed.");
    await mustSayNotRun(1, "after a reload");
  },
  expect: { vault: {}, wire: { requests: 4 } },
};
