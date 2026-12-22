import { $, browser, expect } from "@wdio/globals";
import { openChat, sendPrompt, submitComposer, waitForIdle, waitForRestoredTabs, waitForTranscript } from "../support/chat";
import { expectUserSees } from "../support/visible";
import type { Scenario } from "../support/scenario";
import { held, text } from "../../support/fake-gateway";

async function reloadPlugin(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    const plugins = (app as unknown as {
      plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> };
    }).plugins;
    await plugins.disablePlugin("agentic-chat");
    await plugins.enablePlugin("agentic-chat");
  });
  await openChat();
}

async function markUserBubble(needle: string, label: string): Promise<void> {
  // A redraw (the compaction record landing) may replace the bubble: mark it again until it stays.
  await browser.waitUntil(
    async () =>
      await browser.execute(
        ({ needle: text, label: name }) => {
          const el = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-user")).find((bubble) =>
            (bubble.innerText ?? "").includes(text),
          );
          el?.setAttribute("data-e2e-user", name);
          return !!el;
        },
        { needle, label },
      ),
    { timeout: 10_000, timeoutMsg: `no user bubble holds ${needle}` },
  );
  await browser.waitUntil(
    async () => {
      try {
        await expectUserSees(`[data-e2e-user="${label}"]`);
        return true;
      } catch {
        await browser.execute(
          ({ needle: text, label: name }) =>
            Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-user"))
              .find((bubble) => (bubble.innerText ?? "").includes(text))
              ?.setAttribute("data-e2e-user", name),
          { needle, label },
        );
        return false;
      }
    },
    { timeout: 10_000, timeoutMsg: `the user cannot see the ${label} bubble` },
  );
}

/** CMD-13: compaction changes only what the model sees; every message stays, also after reload. */
export const compactKeepsFullHistoryAndCutLine: Scenario = {
  id: "CMD-compact-full-history",
  claims: ["CMD-13"],
  vault: {},
  turns: [
    text("First answer."),
    text("Second answer."),
    text("## Goal\n\n- keep the earlier plan"),
    text("Third answer."),
  ],
  act: async () => {
    await sendPrompt(`alpha question ${"plan detail ".repeat(60)}`);
    await waitForTranscript("First answer.", 30_000);
    await waitForIdle();
    await sendPrompt(`bravo question ${"plan detail ".repeat(60)}`);
    await waitForTranscript("Second answer.", 30_000);
    await waitForIdle();

    await submitComposer("/compact");
    await waitForTranscript("Compacted.", 30_000);
    await waitForTranscript("Summarized earlier conversation", 30_000);
    await waitForIdle();

    await markUserBubble("alpha question", "alpha");
    await markUserBubble("bravo question", "bravo");
    await expectUserSees(".agentic-chat-context-cut");
    expect(await $(".agentic-chat-context-cut").getText()).toBe("Earlier turns are summarized for the model");
    await expectUserSees(".agentic-chat-compaction");
    // C3: the folded summary is Markdown inside the fold.
    await browser.execute(() => {
      document.querySelector<HTMLElement>(".agentic-chat-compaction-summary > summary")?.click();
    });
    await expectUserSees(".agentic-chat-compaction-summary-body h2");
    await expectUserSees(".agentic-chat-compaction-summary-body li");

    // An edit of the newest turn keeps the summary and the cut line, and no turn shows twice.
    await $('[data-e2e-user="bravo"]').click();
    await submitComposer("bravo edited");
    await waitForTranscript("Third answer.", 30_000);
    await waitForIdle();
    await expectUserSees(".agentic-chat-context-cut");
    await expectUserSees(".agentic-chat-compaction");
    const shown = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-user")).map((bubble) =>
        (bubble.innerText ?? "").trim().split(/\s+/).slice(0, 2).join(" "),
      ),
    );
    expect(shown).toEqual(["alpha question", "bravo edited"]);

    // After a plugin reload the same messages, card, cut line, and Markdown summary show.
    await reloadPlugin();
    await waitForTranscript("First answer.", 30_000);
    await waitForRestoredTabs();
    await markUserBubble("alpha question", "alpha");
    await markUserBubble("bravo edited", "bravo");
    await expectUserSees(".agentic-chat-context-cut");
    await expectUserSees(".agentic-chat-compaction");
    await browser.execute(() => {
      document.querySelector<HTMLElement>(".agentic-chat-compaction-summary > summary")?.click();
    });
    await expectUserSees(".agentic-chat-compaction-summary-body h2");
  },
  expect: {
    sees: ["First answer.", "Third answer.", "Compacted.", "Summarized earlier conversation"],
    vault: {},
    wire: {
      requests: 4,
      bodyContains: [{ request: 3, text: "keep the earlier plan" }, { request: 3, text: "bravo edited" }],
    },
  },
};

/** C4: a no-gain pass leaves a saved card with sizes and cost, also after reload. */
export const compactNoGainCard: Scenario = {
  id: "CMD-compact-no-gain-card",
  claims: ["CMD-13"],
  vault: {},
  turns: [
    text("First answer."),
    text("Second answer."),
    text(`## Goal\n- ${"detail ".repeat(1_500)}`),
  ],
  act: async () => {
    await sendPrompt("alpha question");
    await waitForTranscript("First answer.", 30_000);
    await waitForIdle();
    await sendPrompt("bravo question");
    await waitForTranscript("Second answer.", 30_000);
    await waitForIdle();
    await submitComposer("/compact");
    await waitForTranscript("Compaction skipped", 30_000);
    await waitForIdle();
    await expectUserSees(".agentic-chat-compaction-notice");
    const live = await $(".agentic-chat-compaction-notice").getText();
    expect(live).toContain("estimated tokens");
    expect(live).toContain("Try cost $");

    await reloadPlugin();
    await waitForTranscript("Compaction skipped", 30_000);
    await expectUserSees(".agentic-chat-compaction-notice");
    const saved = await $(".agentic-chat-compaction-notice").getText();
    expect(saved).toContain("estimated tokens");
    expect(saved).toContain("Try cost $");
  },
  expect: {
    sees: ["Compaction skipped"],
    vault: {},
    wire: { requests: 3 },
  },
};

/** C5: Stop during manual /compact leaves the model context unchanged and saves the card. */
export const compactStop: Scenario = {
  id: "CMD-compact-stop",
  claims: ["CMD-13"],
  vault: {},
  turns: [
    text("First answer."),
    text("Second answer."),
    held(text("Summary that never arrives.")),
    text("After stop."),
  ],
  act: async (gateway) => {
    await sendPrompt(`alpha question ${"plan detail ".repeat(60)}`);
    await waitForTranscript("First answer.", 30_000);
    await waitForIdle();
    await sendPrompt(`bravo question ${"plan detail ".repeat(60)}`);
    await waitForTranscript("Second answer.", 30_000);
    await waitForIdle();

    await submitComposer("/compact");
    await gateway.waitForRequests(3);
    await expectUserSees('[data-ac="stop"]');
    await $('[data-ac="stop"]').click();
    try {
      gateway.release(3);
    } catch {
      // The request was already aborted and removed.
    }
    await waitForTranscript("Compaction stopped. Nothing changed. Cost", 30_000);
    await waitForIdle();
    await expectUserSees(".agentic-chat-compaction-notice");
    expect(await $(".agentic-chat-compaction-notice").getText()).toContain("Compaction stopped. Nothing changed. Cost $");

    await reloadPlugin();
    await waitForTranscript("Compaction stopped. Nothing changed. Cost", 30_000);
    await expectUserSees(".agentic-chat-compaction-notice");

    await sendPrompt("continue after stop");
    await waitForTranscript("After stop.", 30_000);
    await waitForIdle();
  },
  expect: {
    sees: ["Compaction stopped. Nothing changed. Cost", "After stop."],
    vault: {},
    wire: {
      requests: 4,
      bodyContains: [{ request: 3, text: "alpha question" }],
      bodyAbsent: ["Summary that never arrives."],
    },
  },
};
