import { browser } from "@wdio/globals";
import { sendPrompt, waitForTranscript } from "../support/chat";
import { readSessionJsonl, type Scenario } from "../support/scenario";
import { noticeText } from "../support/settings-scenario";
import { fail, held, text } from "../../support/fake-gateway";

/** A gateway that bends the protocol (TURN-12, rejected `stream_options`, stays at the Wire level: the e2e path never sends that field), a failed request the user retries, and a spend cap. */

// 3000 prompt and 1100 completion tokens: $0.05 at the fake model's price.
const USAGE = { prompt_tokens: 3000, completion_tokens: 1100 };

export const gatewayStreamsWithoutFinishReason: Scenario = {
  id: "TURN-stream-without-finish-reason",
  claims: ["TURN-13"],
  gateway: {},
  vault: {},
  turns: [text("A normal answer.", { quirks: { alwaysStream: true, noFinishReason: true } })],
  act: async () => {
    await sendPrompt("hello");
    await waitForTranscript("A normal answer.", 30_000);
  },
  expect: {
    sees: ["A normal answer."],
    notSees: ["Retry"],
    vault: {},
    session: { roles: ["user", "assistant"], stopReasons: ["stop"] },
    wire: { requests: 1 },
  },
};

export const retrySendsOnce: Scenario = {
  id: "TURN-retry-sends-once",
  claims: ["TURN-19"],
  vault: {},
  turns: [fail(401, JSON.stringify({ error: { message: "Incorrect API key provided" } })), text("Second try worked.")],
  act: async () => {
    await sendPrompt("retry me once");
    await waitForTranscript("401", 30_000);
    await browser.$('[aria-label="Retry the failed request"]').click();
    await waitForTranscript("Second try worked.", 30_000);
  },
  expect: {
    sees: ["Second try worked."],
    vault: {},
    notSees: ["Incorrect API key"],
    // The user text is in the session once, and in request 2 once. The reason of the failure stays, also after Retry took its reply out.
    session: { roles: ["user", "assistant"], contains: ["Incorrect API key provided"] },
    wire: {
      requests: 2,
      custom: (requests) => {
        const copies = JSON.stringify(requests[1]?.body).split("retry me once").length - 1;
        return copies === 1 ? [] : [`wire: request 2 has the user text ${copies} times, expected once`];
      },
    },
  },
};

export const costAlertStaysInSession: Scenario = {
  id: "TURN-cost-alert-is-saved",
  claims: ["TURN-19"],
  settings: { notifications: { costAlertUsd: 0.01 } },
  vault: {},
  turns: [text("An answer that costs five cents.", { usage: USAGE })],
  act: async () => {
    await sendPrompt("hello");
    await waitForTranscript("An answer that costs five cents.", 30_000);
    await browser.waitUntil(async () => (await noticeText()).includes("$0.05"), { timeout: 5_000, timeoutMsg: "no notice names the cost" });
    await browser.waitUntil(async () => (await readSessionJsonl()).includes('"alertUsd":0.01'), { timeout: 5_000, timeoutMsg: "the session file does not hold the cost alert" });
  },
  expect: { sees: ["An answer that costs five cents."], vault: {}, session: { roles: ["user", "assistant"] }, wire: { requests: 1 } },
};

export const spendCapBlocksSecondSend: Scenario = {
  id: "TURN-blocked-send-keeps-text",
  claims: [],
  settings: { notifications: { costCapUsd: 0.01 } },
  vault: {},
  turns: [text("First answer.", { usage: USAGE }), text("Never asked.")],
  act: async () => {
    await sendPrompt("first");
    await waitForTranscript("First answer.", 30_000);
    // The conversation is now over its cap: the next send does not reach the model.
    await sendPrompt("second question");
    await waitForTranscript('Raise "Spend cap per conversation"', 30_000);
    // The blocked send keeps its text in the composer (#579).
    if ((await browser.$('[data-ac="composer-input"]').getValue()) !== "second question") throw new Error("the blocked send lost the composer text");
  },
  expect: {
    // The block says how to go on (the first turn's own cap message does not).
    sees: ['Raise "Spend cap per conversation"'],
    // A blocked send leaves no user bubble behind (#579).
    notSees: ["second question"],
    vault: {},
    // One chat request: the blocked send never reached the gateway, and no second turn was started.
    session: { roles: ["user", "assistant"] },
    wire: { requests: 1 },
  },
};

export const stopThenReplace: Scenario = {
  id: "TURN-stop-then-replace",
  claims: ["TURN-3"],
  vault: {},
  turns: [held(text("OLD-STOPPED-ANSWER")), text("The replacement answer.")],
  act: async (gateway) => {
    await sendPrompt("first question");
    await gateway.waitForRequests(1);
    // Queue a draft while the turn runs, then stop: the draft must not send by itself.
    await sendPrompt("replacement after stop");
    await browser.$('[data-ac="composer-input"]').click();
    await browser.keys(["Escape"]);
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state"))) === "send", { timeout: 10_000, timeoutMsg: "stop did not settle and disarm the queued draft" });
    if ((await browser.$('[data-ac="composer-input"]').getValue()) !== "replacement after stop") throw new Error("the stopped turn lost the draft");
    await browser.$('[data-ac="send"]').click();
    await waitForTranscript("The replacement answer.", 30_000);
  },
  expect: {
    sees: ["The replacement answer."],
    // The stopped answer is never shown, even if the gateway would have sent it.
    notSees: ["OLD-STOPPED-ANSWER"],
    vault: {},
    wire: { requests: 2, bodyContains: [{ request: 1, text: "replacement after stop" }] },
  },
};
