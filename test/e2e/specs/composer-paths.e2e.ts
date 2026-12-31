import { browser, expect, $ } from "@wdio/globals";
import { after, before, beforeEach, describe, it } from "mocha";
import { configureScriptedPlugin, openChat, waitForIdle } from "../support/chat";
import { expectUserSees } from "../support/visible";
import {
  installScriptedTurns,
  readTurn,
  releaseScriptedTurns,
  scriptedCallLabels,
  textTurn,
} from "../support/scripted-stream";

async function waitForCall(label: string): Promise<void> {
  await browser.waitUntil(async () => (await scriptedCallLabels()).includes(label), {
    timeout: 10_000,
    timeoutMsg: `scripted call ${label} never started`,
  });
}

async function sendWithButton(text: string): Promise<void> {
  const input = await $('[data-ac="composer-input"]');
  await input.click();
  await input.setValue(text);
  await $('[data-ac="send"]').click();
}

async function pressEnter(): Promise<void> {
  await browser.keys("Enter");
}

async function transcriptText(): Promise<string> {
  return await $('[data-ac="messages"]').getText();
}

function assertOrdered(transcript: string, parts: string[]): void {
  let cursor = -1;
  for (const part of parts) {
    const index = transcript.indexOf(part);
    if (index === -1) throw new Error(`transcript is missing ${JSON.stringify(part)}:\n${transcript}`);
    if (index <= cursor) throw new Error(`transcript order is wrong at ${JSON.stringify(part)}:\n${transcript}`);
    cursor = index;
  }
}

describe("agentic-chat composer paths", function () {
  before(async function () {
    await installScriptedTurns([
      textTurn("idle send", "Idle send answer."),
      // Hold a tool-call turn so the user can steer before the tool runs. The
      // steering queue drains only after this successful tool batch completes.
      readTurn("steer tool", "Welcome.md", { emitUpdates: true, hold: true }),
      textTurn("steer final", "Steered answer used the added constraint."),
      textTurn("queue held", "Initial queued answer.", { hold: true }),
      textTurn("queue final", "Queued answer used the edited draft."),
      textTurn("stop held", "The stopped answer must not settle.", { delayMs: 15_000 }),
      textTurn("stop replacement", "Replacement answer after stop."),
      {
        label: "thinking then error",
        content: [{ type: "thinking", thinking: "I should check the config first." }],
        stopReason: "error",
        errorMessage: "Provider connection lost mid-stream.",
        emitUpdates: true,
      },
      // #426 item 8: a turn error with the same words as the command error that follows it.
      { label: "same words error", content: [], stopReason: "error", errorMessage: 'No skill named "nope".' },
      // C-failure-paths-7: a provider error says what to do next.
      { label: "bad key error", content: [], stopReason: "error", errorMessage: "openai-compatible API error (401): Invalid API key" },
    ]);

    await configureScriptedPlugin("yolo");
    await openChat();
  });

  after(async function () {
    await releaseScriptedTurns(true);
  });

  beforeEach(async function () {
    await releaseScriptedTurns(false);
  });

  it("sends with Enter while the agent is idle", async function () {
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("idle send prompt");
    await pressEnter();

    await browser.waitUntil(async () => (await transcriptText()).includes("Idle send answer."), {
      timeout: 10_000,
      timeoutMsg: "idle Enter send never rendered the scripted answer",
    });
    expect(await input.getValue()).toBe("");
    assertOrdered(await transcriptText(), ["idle send prompt", "Idle send answer."]);
    expect(await scriptedCallLabels()).toEqual(["idle send"]);
  });

  it("steers after a successful tool call while the agent is running", async function () {
    await sendWithButton("steer start prompt");
    await waitForCall("steer tool");

    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("keep the answer concise");
    await pressEnter();

    await browser.waitUntil(async () => (await input.getValue()) === "", {
      timeout: 5_000,
      timeoutMsg: "steering text was not cleared from the composer",
    });
    await browser.waitUntil(
      async () => (await $('[data-ac="status"]').getText()).includes("Queued for the active turn."),
      { timeout: 5_000, timeoutMsg: "steering status was not reported" },
    );
    expect(await scriptedCallLabels()).toEqual(["idle send", "steer tool"]);

    await releaseScriptedTurns(true);

    await browser.waitUntil(async () => (await transcriptText()).includes("Steered answer used the added constraint."), {
      timeout: 10_000,
      timeoutMsg: "steered scripted answer did not render",
    });
    assertOrdered(await transcriptText(), [
      "steer start prompt",
      "Read 1 note",
      "keep the answer concise",
      "Steered answer used the added constraint.",
    ]);
    expect(await scriptedCallLabels()).toEqual(["idle send", "steer tool", "steer final"]);
  });

  it("holds the Queue action until the active turn ends", async function () {
    await sendWithButton("queue start prompt");
    await waitForCall("queue held");

    await sendWithButton("queued draft before edit");
    await (await $('[data-ac="queued-edit"]')).click();
    const input = await $('[data-ac="composer-input"]');
    expect(await input.getValue()).toBe("queued draft before edit");
    await sendWithButton("queued draft after edit");
    await expect($('[data-ac="queued-message"]')).toHaveText(expect.stringContaining("queued draft after edit"));

    await releaseScriptedTurns(true);

    await browser.waitUntil(async () => (await transcriptText()).includes("Queued answer used the edited draft."), {
      timeout: 10_000,
      timeoutMsg: "queued scripted answer did not render",
    });
    const transcript = await transcriptText();
    expect(transcript).not.toContain("queued draft before edit");
    assertOrdered(transcript, ["queue start prompt", "Initial queued answer.", "queued draft after edit", "Queued answer used the edited draft."]);
    expect(await scriptedCallLabels()).toEqual(["idle send", "steer tool", "steer final", "queue held", "queue final"]);
  });

  it("stops, then sends the draft as a replacement turn", async function () {
    await sendWithButton("stop start prompt");
    await waitForCall("stop held");

    // Queue a message first, then stop with Escape. It must not auto-send.
    await sendWithButton("replacement after stop");
    await (await $('[data-ac="composer-input"]')).click();
    await browser.keys(["Escape"]);

    await browser.waitUntil(
      async () => !(await browser.execute(() => document.querySelector('[data-ac="tab"]')?.getAttribute("data-ac-state") === "running")),
      { timeout: 5_000, timeoutMsg: "the stopped turn never settled" },
    );
    const input = await $('[data-ac="composer-input"]');
    expect(await input.getValue()).toBe("replacement after stop");
    await browser.waitUntil(
      async () => (await $('[data-ac="send"]').getAttribute("data-ac-state")) === "send",
      { timeout: 5_000, timeoutMsg: "the round button did not go back to Send after the stop" },
    );

    await $('[data-ac="send"]').click();

    await browser.waitUntil(async () => (await transcriptText()).includes("Replacement answer after stop."), {
      timeout: 10_000,
      timeoutMsg: "replacement turn after stop never rendered",
    });
    const transcript = await transcriptText();
    expect(transcript).not.toContain("The stopped answer must not settle.");
    assertOrdered(transcript, ["stop start prompt", "replacement after stop", "Replacement answer after stop."]);
    expect(await scriptedCallLabels()).toEqual([
      "idle send",
      "steer tool",
      "steer final",
      "queue held",
      "queue final",
      "stop held",
      "stop replacement",
    ]);
  });

  it("inserts a newline with Shift+Enter without sending", async function () {
    const input = await $('[data-ac="composer-input"]');
    await input.click();
    await input.setValue("line one");
    await browser.keys(["Shift", "Enter"]);

    const value = await input.getValue();
    expect(value).toContain("\n");
    expect(value.trim()).toBe("line one");
    // No new scripted call: Shift+Enter must not submit the draft.
    expect(await scriptedCallLabels()).toHaveLength(7);

    await input.clearValue();
  });

  it("keeps the reasoning trace of a failed turn, live and after a history re-render", async function () {
    await sendWithButton("think, then fail");
    await browser.waitUntil(
      async () => (await transcriptText()).includes("Provider connection lost mid-stream."),
      { timeout: 10_000, timeoutMsg: "the scripted error never rendered" },
    );
    // The turn's reasoning lives in its activity line, above the message.
    const readTrace = async () =>
      await browser.execute(() => {
        const banner = Array.from(document.querySelectorAll('[data-ac="turn-error"]')).pop();
        let node = banner?.closest('[data-ac="assistant-message"]')?.previousElementSibling ?? null;
        while (node && node.getAttribute("data-ac") !== "activity") node = node.previousElementSibling;
        return Array.from(node?.querySelectorAll(".agentic-chat-thought:not(.is-empty) .agentic-chat-thought-text") ?? []).map(
          (body) => (body.textContent ?? "").trim(),
        );
      });
    await browser.waitUntil(async () => JSON.stringify(await readTrace()) === JSON.stringify(["I should check the config first."]), {
      timeout: 3_000,
      timeoutMsg: "the live turn did not render exactly one reasoning trace",
    });
    // History replay renders the same turn in one synchronous block.
    await browser.executeObsidian(({ app }) => {
      const leaf = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0];
      const view = leaf?.view as unknown as { renderTranscript: (m: unknown[]) => void; service: { getMessages: () => unknown[] } };
      view.renderTranscript(view.service.getMessages());
    });
    expect(await readTrace()).toEqual(["I should check the config first."]);
  });

  it("shows a command's error even when a failed turn used the same words (#426 item 8)", async function () {
    await sendWithButton("fail with the same words");
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelectorAll('[data-ac="turn-error"]').length)) > 0 &&
        (await transcriptText()).includes('No skill named "nope".'),
      { timeout: 10_000, timeoutMsg: "the scripted turn error never rendered" },
    );
    const panelsBefore = await browser.execute(() => document.querySelectorAll('[data-ac="error"]').length);
    await sendWithButton("/skill nope");
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelectorAll('[data-ac="error"]').length)) > panelsBefore,
      { timeout: 5_000, timeoutMsg: "the command's error panel never rendered" },
    );
    await expectUserSees('[data-ac="messages"] > [data-ac="error"]:last-child');
    const panel = await browser.execute(() => {
      const panels = Array.from(document.querySelectorAll<HTMLElement>('[data-ac="error"]'));
      return panels[panels.length - 1]?.innerText ?? "";
    });
    expect(panel).toContain('No skill named "nope".');
  });

  it("tells the user what to do after a provider rejects the API key (C-failure-paths-7)", async function () {
    await sendWithButton("bad key error");
    await expectUserSees('[data-ac="turn-error"] .agentic-chat-error-hint', { timeout: 10_000 });
    const hint = await $('[data-ac="turn-error"] .agentic-chat-error-hint').getText();
    expect(hint).toContain("Check the API key");
    await waitForIdle();
  });

  it("shows a failed turn's error without an empty green Thought pill", async function () {
    // Every scripted turn is used, so the next request fails at the provider.
    await sendWithButton("no scripted turn is left for this prompt");
    const error = await $('[data-ac="turn-error"]');
    await error.waitForExist({ timeout: 10_000 });
    const bubble = await browser.execute(() => {
      const banner = Array.from(document.querySelectorAll('[data-ac="turn-error"]')).pop();
      let node = banner?.closest('[data-ac="assistant-message"]')?.previousElementSibling ?? null;
      while (node && node.getAttribute("data-ac") !== "activity") node = node.previousElementSibling;
      // A shown (not .is-empty) entry with no text would be an empty "Thought".
      const shown = Array.from(node?.querySelectorAll<HTMLElement>(".agentic-chat-thought:not(.is-empty)") ?? []);
      return {
        bannerText: banner?.textContent ?? "",
        emptyPills: shown.filter((entry) => !entry.querySelector(".agentic-chat-thought-text")?.textContent?.trim()).length,
      };
    });
    expect(bubble.bannerText.length).toBeGreaterThan(0);
    expect(bubble.emptyPills).toBe(0);
  });

  it("cancels a preparing turn with Stop and with Escape, restoring the draft", async function () {
    const viewType = "agentic-chat-chat-view";
    const patch = async (): Promise<void> => {
      const patched = await browser.executeObsidian(async ({ app }, type) => {
        const view = app.workspace.getLeavesOfType(type)[0]?.view as unknown as {
          service?: { conversation?: { refreshConfiguration: (signal?: AbortSignal) => Promise<void> } };
        };
        const conversation = view?.service?.conversation;
        if (!conversation) return false;
        const holder = globalThis as unknown as {
          __e2ePrepareHold?: { original: (signal?: AbortSignal) => Promise<void> };
        };
        holder.__e2ePrepareHold ??= { original: conversation.refreshConfiguration };
        conversation.refreshConfiguration = (signal?: AbortSignal) =>
          new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        return true;
      }, viewType);
      expect(patched).toBe(true);
    };
    const restore = async (): Promise<void> => {
      await browser.executeObsidian(async ({ app }, type) => {
        const view = app.workspace.getLeavesOfType(type)[0]?.view as unknown as {
          service?: { conversation?: { refreshConfiguration: (signal?: AbortSignal) => Promise<void> } };
        };
        const holder = globalThis as unknown as {
          __e2ePrepareHold?: { original: (signal?: AbortSignal) => Promise<void> };
        };
        if (view?.service?.conversation && holder.__e2ePrepareHold) {
          view.service.conversation.refreshConfiguration = holder.__e2ePrepareHold.original;
        }
        delete holder.__e2ePrepareHold;
      }, viewType);
    };

    const input = await $('[data-ac="composer-input"]');
    const callsBefore = (await scriptedCallLabels()).length;
    await patch();
    try {
      for (const action of ["Stop button", "Escape key"] as const) {
        const draft = `held while preparing (${action})`;
        await input.click();
        await input.setValue(draft);
        await $('[data-ac="send"]').click();
        await expectUserSees('[data-ac="stop"]');
        // Not accepted yet: the bubble already shows, and Stop or Escape takes it back.
        await browser.waitUntil(async () => (await transcriptText()).includes(draft), {
          timeout: 5_000,
          timeoutMsg: "the sent message did not show while the turn prepared",
        });
        if (action === "Stop button") {
          await $('[data-ac="stop"]').click();
        } else {
          await input.click();
          await browser.keys(["Escape"]);
        }
        await waitForIdle();
        await browser.waitUntil(async () => (await input.getValue()) === draft, {
          timeout: 5_000,
          timeoutMsg: `the draft was not restored after ${action}`,
        });
        expect(await transcriptText()).not.toContain(draft);
        expect((await scriptedCallLabels()).length).toBe(callsBefore);
      }
    } finally {
      await restore();
    }
  });

  it("rewind to here hides what sending would remove, and Cancel brings it back (#784)", async function () {
    const lastAnswer = '[data-ac="messages"] > :last-child';
    await expectUserSees(lastAnswer);
    const answerText = await $(lastAnswer).getText();
    const first = await $('[data-ac="user-message"]');
    await first.click();
    await expectUserSees('[data-ac="status"]');
    expect(await $('[data-ac="status"]').getText()).toContain("Rewind to here: sending removes this reply and");
    expect(await $(lastAnswer).isDisplayed()).toBe(false);
    // A settings save redraws the bar. The part is still hidden, so the line must still say so.
    await browser.executeObsidian(async ({ app }) => {
      const { plugins } = app as unknown as { plugins: { plugins: Record<string, { saveSettings(): Promise<void> }> } };
      await plugins.plugins["agentic-chat"].saveSettings();
    });
    await expectUserSees('[data-ac="status"]');
    expect(await $('[data-ac="status"]').getText()).toContain("Rewind to here: sending removes this reply and");
    // An error that appears while editing (a blocked resend) stays readable.
    await browser.executeObsidian(({ app }) => {
      const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0].view as unknown as { renderErrorMessage(text: string): void };
      view.renderErrorMessage("Blocked resend.");
    });
    await expectUserSees('[data-ac="messages"] > .agentic-chat-info-error');
    await $('[data-ac="edit-cancel"]').click();
    await browser.waitUntil(async () => (await transcriptText()).includes(answerText));
  });
});

