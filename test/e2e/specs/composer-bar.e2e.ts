import { mkdirSync } from "node:fs";
import { $, browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { submitComposer, VIEW_TYPE_AGENT_CHAT, waitForIdle, waitForTranscript } from "../support/chat";
import { expectNoOverlap, expectWithinWindow } from "../support/layout";
import { expectUserSees } from "../support/visible";
import { onlyWhen, text, tool, tools } from "../../support/fake-gateway";
import { closeGateway, useGateway } from "../support/wire";

/**
 * U4-B in real Obsidian: the session total in the composer bar (subagents
 * included, U4 #8) and the private active-note chip (U4 #11).
 */

const FOLDER = "U4B";
const NOTE = `${FOLDER}/Note.md`;
const PRIVATE_NOTE = `${FOLDER}/Private/Diary.md`;
const SHOTS = "logs/pr-u4b-shots";

/** Tokens that the gateway's price turns into `cost` dollars: $0.00001 per prompt token, no completion tokens. */
const paid = (cost: number) => ({ usage: { prompt_tokens: Math.round(cost / 0.00001), completion_tokens: 0 } });
const has = (body: Record<string, unknown> | undefined, needle: string): boolean => JSON.stringify(body ?? {}).includes(needle);

describe("U4-B composer bar: session cost and private chip", function () {
  before(async function () {
    await browser.executeObsidian(async ({ app }, { folder, note, privateNote }) => {
      for (const path of [folder, `${folder}/Private`]) if (!app.vault.getAbstractFileByPath(path)) await app.vault.createFolder(path);
      if (!app.vault.getAbstractFileByPath(note)) await app.vault.create(note, "# Note\n\nshort note");
      if (!app.vault.getAbstractFileByPath(privateNote)) await app.vault.create(privateNote, "# Diary\n\nDIARY-BODY");
    }, { folder: FOLDER, note: NOTE, privateNote: PRIVATE_NOTE });
    await useGateway([]);
  });

  after(async function () {
    await closeGateway();
    await browser.executeObsidian(async ({ app, obsidian }, folder) => {
      const entry = app.vault.getAbstractFileByPath(folder);
      if (entry instanceof obsidian.TFolder) await app.vault.trash(entry, true);
    }, FOLDER);
  });

  it("U4 #8: the composer bar shows the session total, subagents included", async function () {
    // The parent and its child ask at the same time: each turn goes to the request it belongs to.
    const PROMPT = "delegate and count";
    await useGateway(
      [
        onlyWhen((body) => has(body, PROMPT) && !has(body, "Started subagent"), tool("subagent", { agent: "explorer", task: "read the note" }, { id: "u4b-sub", ...paid(0.001) })),
        onlyWhen((body) => !has(body, PROMPT) && !has(body, "u4b-r1"), tool("read", { path: NOTE }, { id: "u4b-r1", ...paid(0.002) })),
        onlyWhen((body) => !has(body, PROMPT) && has(body, "u4b-r1"), text("CHILD-REPORT the note is short.", paid(0.002))),
        onlyWhen((body) => has(body, PROMPT) && has(body, "Started subagent"), text("COST-END done.", paid(0.001))),
        // The child's report may reach the parent as one more request: it costs nothing here.
        onlyWhen((body) => has(body, PROMPT) && has(body, "Started subagent"), text("Noted.", { usage: { prompt_tokens: 0, completion_tokens: 0 } })),
      ],
    );
    await submitComposer("delegate and count");
    await waitForTranscript("COST-END done.");
    await waitForIdle();
    // The child can still run when the parent is done: its cost counts once it has finished.
    await $('[data-ac="step"].is-child-running').waitForExist({ reverse: true, timeout: 30_000, timeoutMsg: "the subagent never finished" });
    let shown: string | null | undefined;
    await browser.waitUntil(
      async () => (shown = await browser.execute(() => document.querySelector('[data-ac="session-cost"]')?.textContent)) === "$0.0060",
      { timeout: 5_000, timeoutMsg: "the composer bar never showed the session total $0.0060" },
    ).catch((error: unknown) => {
      throw new Error(`session total shown: ${String(shown)}; ${String(error)}`);
    });
    await expectWithinWindow(['[data-ac="session-cost"]']);
    await expectNoOverlap('[data-ac="session-cost"]', '[data-ac="model-pill"]');
  });

  it("U4 #11: a private active note shows a lock chip and is never sent", async function () {
    await browser.executeObsidian(async ({ app, obsidian }, { privateNote, viewType }) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { ignoredGlobs: string }; saveSettings: () => Promise<void> }> } }).plugins.plugins["agentic-chat"];
      plugin.settings.ignoredGlobs = "U4B/Private/, #private";
      await plugin.saveSettings();
      const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as { service: { reloadRuntimeResources: () => Promise<unknown> } };
      await view.service.reloadRuntimeResources();
      const file = app.vault.getAbstractFileByPath(privateNote);
      if (!(file instanceof obsidian.TFile)) throw new Error("missing private note");
      // As a user opens a note: the file in a tab, and that tab active.
      const leaf = app.workspace.getLeaf("tab");
      await leaf.openFile(file);
      app.workspace.setActiveLeaf(leaf, { focus: true });
    }, { privateNote: PRIVATE_NOTE, viewType: VIEW_TYPE_AGENT_CHAT });
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelector('[data-ac="private-chip"]')?.textContent ?? "")).includes("private, not sent"),
      { timeout: 5_000, timeoutMsg: "the private chip never showed" },
    );
    await expectWithinWindow(['[data-ac="private-chip"]']);
    mkdirSync(SHOTS, { recursive: true });
    await browser.saveScreenshot(`${SHOTS}/u4b-composer-bar.png`);

    const gateway = await useGateway([text("PRIVATE-END nothing from the diary.")], { newConversation: false });
    await submitComposer("summarize this note");
    await waitForTranscript("PRIVATE-END");
    await waitForIdle();
    const sent = await browser.executeObsidian(({ app }, viewType) => {
      const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as { service: { getMessages: () => unknown[] } };
      return JSON.stringify(view.service.getMessages());
    }, VIEW_TYPE_AGENT_CHAT);
    expect(sent).not.toContain("DIARY-BODY");
    // What the model was sent: no diary text on the wire either.
    expect(JSON.stringify(gateway.chatRequests.map((request) => request.body))).not.toContain("DIARY-BODY");
  });

  it("a spend cap reached in a tool batch: the tools finish, and the user sees one message with no Retry", async function () {
    const setCap = (usd: number) =>
      browser.executeObsidian(async ({ app }, value) => {
        const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { notifications: { costCapUsd: number } }; saveSettings: () => Promise<void> }> } }).plugins.plugins["agentic-chat"];
        plugin.settings.notifications.costCapUsd = value;
        await plugin.saveSettings();
      }, usd);
    await setCap(0.01);
    try {
      const gateway = await useGateway(
        [
          tools([{ name: "read", args: { path: NOTE }, id: "cap-r1" }, { name: "read", args: { path: NOTE }, id: "cap-r2" }], paid(0.02)),
          text("CAP-MUST-NOT-RUN", paid(0.001)),
        ],
        // A clean chat (an earlier test leaves its own error bubble behind), and the price the gateway lists is read when it starts.
        {},
      );
      await submitComposer("read the note twice");
      await browser.waitUntil(
        async () => (await browser.execute(() => document.querySelectorAll('[data-ac="error"]').length)) > 0,
        { timeout: 10_000, timeoutMsg: "the spend cap message never showed" },
      );
      await waitForIdle();
      await expectUserSees('[data-ac="error"]');
      const seen = await browser.execute(() => ({
        panels: Array.from(document.querySelectorAll('[data-ac="error"]')).map((el) => (el as HTMLElement).innerText),
        bubbleErrors: Array.from(document.querySelectorAll('[data-ac="turn-error"]')).map((el) => (el as HTMLElement).innerText),
        retryButtons: document.querySelectorAll(".agentic-chat-error-retry").length,
        failedSteps: document.querySelectorAll('[data-ac-state="error"]').length,
        text: document.body.innerText,
      }));
      // One message, in the cap's words; no raw abort text; no Retry button; no failed tool row.
      expect(seen.panels).toHaveLength(1);
      expect(seen.panels[0]).toContain("Spend cap of $0.01 reached");
      expect(seen.bubbleErrors).toEqual([]);
      expect(seen.retryButtons).toBe(0);
      expect(seen.failedSteps).toBe(0);
      expect(seen.text).not.toContain("throwIfAborted");
      expect(seen.text).not.toContain("CAP-MUST-NOT-RUN");
      // The cap stopped the turn before the next model call: the model was asked once.
      expect(gateway.chatRequests).toHaveLength(1);
    } finally {
      await setCap(0);
    }
  });
});
