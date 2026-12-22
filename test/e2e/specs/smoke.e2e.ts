import { browser, expect, $, $$ } from "@wdio/globals";
import { afterEach, before, describe, it } from "mocha";
import {
  allowApproval,
  configureScriptedPlugin,
  confirmSessionDelete,
  denyApproval,
  dismissOpenApproval,
  latestInfoText,
  noteExists,
  openChat,
  readNote,
  submitComposer,
  transcriptText,
  trashPaths,
  VIEW_TYPE_AGENT_CHAT,
  waitForIdle,
  waitForTranscript,
} from "../support/chat";
import { composerHitTest, settleUi } from "../support/layout";
import { expectUserSees } from "../support/visible";
import { installScriptedTurns, releaseScriptedTurns, scriptedCallLabels, textTurn, toolTurn } from "../support/scripted-stream";
import {
  closeAgenticChatSettings,
  openAgenticChatSettings,
  readSecret,
  readSettingSelect,
  readSettingText,
  readStoredData,
  selectSettingsTab,
  setSettingSelect,
  setSettingText,
  waitForAgenticChatSetting,
  waitForSetting,
} from "../support/settings-ui";

/**
 * The smoke proves the seams unit tests cannot reach, one journey per test:
 * the view mounts and can be hit, slash commands route locally, context
 * attaches, a turn renders and stops, approvals gate the vault, settings
 * persist without leaking the key, sessions survive, the editor sends a selection to
 * the composer, and the autocomplete menu is visible. No model and no key: every turn is scripted.
 * Each test installs its own scripted turns, so one failure stays in one test
 * (#393 T13).
 */

const WRITE_PATH = "E2E-Smoke-Write.md";
const DENIED_PATH = "E2E-Smoke-Denied.md";
const PRIVATE_NOTE = "Private/Smoke-Secret.md";
const SMOKE_KEY = "smoke-e2e-gateway-placeholder";
const SMOKE_KEY_SECRET_ID = "agentic-chat-openai-compatible-api-key";
const SMOKE_BASE_URL = "https://smoke.example/api";

async function setIgnoredGlobs(globs: string): Promise<void> {
  await browser.executeObsidian(async ({ app }, value) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { settings?: { ignoredGlobs?: string }; saveSettings?: () => Promise<void> }> };
    }).plugins?.plugins?.["agentic-chat"];
    if (!plugin?.settings) throw new Error("agentic-chat plugin not found");
    plugin.settings.ignoredGlobs = value;
    await plugin.saveSettings?.();
  }, globs);
}

async function openNote(path: string, body: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app, obsidian }, notePath, noteBody) => {
      const folder = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
      if (folder && !app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder);
      const existing = app.vault.getAbstractFileByPath(notePath);
      const file = existing instanceof obsidian.TFile ? existing : await app.vault.create(notePath, noteBody);
      if (existing instanceof obsidian.TFile) await app.vault.modify(existing, noteBody);
      await app.workspace.getLeaf(false).openFile(file);
    },
    path,
    body,
  );
}

/** Text of any composer chip that is not the private-note lock chip (an active-note chip would be one). */
async function activeChipText(): Promise<string | null> {
  return await browser.execute(
    () => document.querySelector<HTMLElement>('[data-ac="chips"] .agentic-chat-chip:not(.is-private)')?.innerText ?? null,
  );
}

/** Wait until Obsidian reports `path` as the active file, so a later "no chip" is not a no-op. */
async function waitActiveFile(path: string): Promise<void> {
  await browser.waitUntil(
    async () => await browser.executeObsidian(({ app }, expected) => app.workspace.getActiveFile()?.path === expected, path),
    { timeout: 5_000, timeoutMsg: `${path} never became the active file` },
  );
}

async function sessionRowTitles(): Promise<string[]> {
  return await browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-session-row .agentic-chat-session-title")).map(
      (el) => el.innerText.trim(),
    ),
  );
}

async function openSessionList(): Promise<void> {
  await submitComposer("/sessions");
  await $(".agentic-chat-session-list").waitForExist({ timeout: 5_000 });
}

async function closeSessionList(): Promise<void> {
  // A backdrop click closes an Obsidian modal; it does not depend on focus.
  await browser.execute(() => {
    const container = document.querySelector(".agentic-chat-session-list")?.closest(".modal-container");
    container?.querySelector<HTMLElement>(".modal-bg")?.click();
  });
  await $(".agentic-chat-session-list").waitForExist({ reverse: true, timeout: 5_000 });
}

describe("agentic-chat smoke", function () {
  before(async function () {
    await configureScriptedPlugin("safe");
    // The service reads ignored globs and the scripted-turn hook when it
    // starts, so both are set before the chat opens.
    await setIgnoredGlobs("Private/");
    await installScriptedTurns([]);
    await openChat();
  });

  afterEach(async function () {
    await releaseScriptedTurns(true);
    await dismissOpenApproval();
    // A failed test can leave the session list open; it would cover the next test.
    if (await $(".agentic-chat-session-list").isExisting()) await closeSessionList().catch(() => {});
    await waitForIdle(5_000).catch(() => {});
  });

  it("mounts the chat view with a reachable composer and its toolbar", async function () {
    await expect($('[data-ac="composer-card"]')).toExist();
    await expect($('[data-ac="tab"]')).toExist();
    expect((await composerHitTest()).hit).toBe(true);
    await expect($('[data-ac="mode-toggle"]')).toBeDisplayed();
    // The arc gauge exists from first render (hidden until a fill is known).
    await expect($('[data-ac="context"]')).toExist();
    // Removed surfaces stay removed.
    await expect($(".agentic-chat-plan-tracker")).not.toExist();
    await expect($(".agentic-chat-plan-badge")).not.toExist();

    // The effort knob only offers choices the model supports. A new install
    // starts on Default (the request names no effort) for a reasoning model;
    // on OpenRouter the next choice is Off.
    const KNOWN_CHOICE = /^(default( \((minimal|low|medium|high|xhigh|max)\))?|off|minimal|low|medium|high|xhigh|max)$/;
    const readEffort = async (): Promise<string> =>
      (await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="effort"]')?.innerText.trim() ?? "")).toLowerCase();
    await expectUserSees('[data-ac="effort"]');
    // The scripted model is a reasoning model on OpenRouter, so a fresh vault
    // reads `default…` (before this release it read `off`).
    const first = await readEffort();
    expect(first).toMatch(/^default( \(\w+\))?$/);
    await $('[data-ac="effort"]').click();
    await browser.waitUntil(async () => (await readEffort()) === "off", {
      timeout: 5_000,
      timeoutMsg: `the knob did not move from ${first} to off`,
    });
    expect(await readEffort()).toMatch(KNOWN_CHOICE);
  });

  it("routes /help, /init, and /compact locally without a model call", async function () {
    await installScriptedTurns([textTurn("init answer", "Init curated the standing instructions.")]);
    await submitComposer("/help");
    const help = await latestInfoText();
    expect(help).toMatch(/Slash commands/);
    expect(help).not.toMatch(
      /\/(plan|todo|config|mode|project|history|semindex|adddir|add-dir|dirs|working-dirs|todos|followup|thinking)\b/,
    );
    expect(help).not.toMatch(/plan (mode|tracker)/i);

    await submitComposer("/init add e2e standing focus");
    await browser.waitUntil(
      async () =>
        (await browser.execute(() => document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]')?.value ?? "")) === "" &&
        (await transcriptText()).includes("/init add e2e standing focus"),
      { timeout: 5_000, timeoutMsg: "/init did not clear the composer and render its full command text" },
    );
    await waitForTranscript("Init curated the standing instructions.");
    await waitForIdle();

    await submitComposer("/compact preserve e2e compact instructions");
    await waitForTranscript("/compact preserve e2e compact instructions", 5_000);
    const lastSent = await browser.executeObsidian(async ({ app }, viewType) => {
      const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as {
        tabs: Array<{ state: { lastSentPrompt: string | null } }>;
        activeTabIndex: number;
      };
      return view.tabs[view.activeTabIndex].state.lastSentPrompt;
    }, VIEW_TYPE_AGENT_CHAT);
    expect(lastSent).not.toBe("/compact preserve e2e compact instructions");
    // `/help` and `/compact` made no model call; only `/init` did.
    expect(await scriptedCallLabels()).toEqual(["init answer"]);
  });

  it("shows the compaction summary inside the Compact card below the kept turn", async function () {
    await submitComposer("/new");
    await installScriptedTurns([
      textTurn("compact first", "First answer."),
      textTurn("compact second", "Second answer."),
      textTurn("compact summary", "The earlier turn in short."),
    ]);
    // Wait for each answer, not only for idle: idle can pass before the turn
    // starts, and then the next send is lost (CI run 47735277071).
    for (const [prompt, answer] of [
      ["alpha question ", "First answer."],
      ["bravo question ", "Second answer."],
    ] as const) {
      await submitComposer(prompt.repeat(60).trim());
      await waitForTranscript(answer);
      await waitForIdle();
    }
    await submitComposer("/compact");
    await waitForTranscript("Summarized earlier conversation", 10_000);
    await waitForTranscript("Compacted.");

    const order = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-user, .agentic-chat-compaction")).map((el) =>
        el.classList.contains("agentic-chat-compaction") ? "card" : (el.innerText.trim().split(/\s/)[0] ?? ""),
      ),
    );
    expect(order).toEqual(["alpha", "bravo", "/compact", "card"]);
    await expectUserSees(".agentic-chat-context-cut");
    if (process.env.AGENTIC_CHAT_SCREENSHOT_DIR) {
      await browser.saveScreenshot(`${process.env.AGENTIC_CHAT_SCREENSHOT_DIR}/compaction-card.png`);
    }
  });

  it("shows no active-note chip for any note (the model gets a pointer, not a chip) (U7 #4)", async function () {
    try {
      // Before U7 #4 this opened as a dashed "ACTIVE" chip that ate a composer row on a phone.
      await openNote("Welcome.md", "# Welcome\nSmoke context.");
      await waitActiveFile("Welcome.md");
      await settleUi();
      expect(await activeChipText()).toBeNull();

      await openNote(PRIVATE_NOTE, "# Secret\nNever attach.");
      await waitActiveFile(PRIVATE_NOTE);
      await settleUi();
      expect(await activeChipText()).toBeNull();

      await openNote("AGENTS.md", "# Standing Instructions\nLoaded implicitly.");
      await waitActiveFile("AGENTS.md");
      await settleUi();
      expect(await activeChipText()).toBeNull();
    } finally {
      await trashPaths([PRIVATE_NOTE, "Private", "AGENTS.md"]);
    }
  });

  it("renders a scripted turn, answers /plan locally, runs /skill, and Stop clears a running turn", async function () {
    await submitComposer("/new");
    await installScriptedTurns([
      textTurn("plain answer", "Scripted smoke answer."),
      textTurn("skill answer", "Skill turn answer."),
      textTurn("held answer", "This answer is held.", { hold: true }),
    ]);

    // `/plan` is gone and is no command: it answers locally, with no model call
    // (the queued "plain answer" turn stays unused until the plain prompt).
    await submitComposer("/plan outline the vault cleanup");
    await waitForTranscript("Unknown command");
    await expect($(".agentic-chat-plan-badge")).not.toExist();
    await submitComposer("outline the vault cleanup");
    await waitForTranscript("Scripted smoke answer.");
    await waitForIdle();
    const transcript = await transcriptText();
    expect(transcript.indexOf("Unknown command")).toBeLessThan(transcript.indexOf("Scripted smoke answer."));

    // `/skill <name>` names the loaded skill before the turn starts.
    await submitComposer("/skill self-knowledge e2e chip probe");
    await browser.waitUntil(
      async () =>
        await browser.execute(() =>
          Array.from(document.querySelectorAll<HTMLElement>('[data-ac="info"], [data-ac="error"]')).some(
            (el) => el.querySelector("summary")?.innerText.trim() === "Skill" && el.innerText.includes("self-knowledge"),
          ),
        ),
      { timeout: 10_000, timeoutMsg: "the Skill block did not name self-knowledge" },
    );
    await waitForTranscript("Skill turn answer.");
    await waitForIdle();

    // A held turn shows Stop; Stop ends the turn and clears the control.
    await submitComposer("hold this turn");
    const stop = await $('[data-ac="stop"]');
    await stop.waitForDisplayed({ timeout: 5_000 });
    await stop.click();
    await waitForIdle(5_000);
    expect(await transcriptText()).not.toContain("This answer is held.");
    expect(await scriptedCallLabels()).toEqual(["plain answer", "skill answer", "held answer"]);
  });

  it("asks before a write: Allow writes and /undo removes it, Deny writes nothing", async function () {
    await configureScriptedPlugin("safe");
    await trashPaths([WRITE_PATH, DENIED_PATH]);
    await installScriptedTurns([
      toolTurn("write call", "smoke-write", "write", { path: WRITE_PATH, content: "smoke write ok" }),
      textTurn("write final", "Wrote the smoke note."),
      toolTurn("denied call", "smoke-denied", "write", { path: DENIED_PATH, content: "must not be written" }),
      textTurn("denied final", "The denied write was not applied."),
    ]);
    try {
      await submitComposer("smoke write a note");
      await allowApproval();
      await browser.waitUntil(async () => (await readNote(WRITE_PATH)).includes("smoke write ok"), {
        timeout: 10_000,
        timeoutMsg: "the approved write never reached the vault",
      });
      await waitForIdle();
      await submitComposer("/undo");
      await browser.waitUntil(async () => !(await noteExists(WRITE_PATH)), {
        timeout: 10_000,
        timeoutMsg: "/undo did not remove the approved write",
      });

      await submitComposer("smoke denied write");
      await denyApproval();
      await waitForTranscript("The denied write was not applied.");
      expect(await noteExists(DENIED_PATH)).toBe(false);
      expect(await scriptedCallLabels()).toEqual(["write call", "write final", "denied call", "denied final"]);
    } finally {
      await trashPaths([WRITE_PATH, DENIED_PATH]);
    }
  });

  it("keeps a settings change after close and reopen, with the key out of data.json", async function () {
    try {
      await openAgenticChatSettings();
      await selectSettingsTab("Models");
      await setSettingSelect("Default profile", "openai-compatible");
      await waitForSetting("Base URL");
      await setSettingText("Base URL", SMOKE_BASE_URL);
      await setSettingText("API key", SMOKE_KEY);
      await waitForAgenticChatSetting(
        (settings) => settings.openaiCompatibleBaseUrl === SMOKE_BASE_URL && settings.openaiCompatibleApiKey === SMOKE_KEY,
        "the Models tab did not save the base URL and key",
      );
      // The key lives in secret storage, never in data.json.
      expect(await readSecret(SMOKE_KEY_SECRET_ID)).toBe(SMOKE_KEY);
      expect(JSON.stringify(await readStoredData())).not.toContain(SMOKE_KEY);

      await closeAgenticChatSettings();
      await openAgenticChatSettings();
      await selectSettingsTab("Models");
      expect(await readSettingSelect("Default profile")).toBe("openai-compatible");
      expect(await readSettingText("Base URL")).toBe(SMOKE_BASE_URL);
    } finally {
      await closeAgenticChatSettings();
      await configureScriptedPlugin("safe");
    }
  });

  it("opens, renames, and deletes a past session from the session list", async function () {
    await submitComposer("/new");
    await installScriptedTurns([textTurn("session answer", "Session smoke answer.")]);
    await submitComposer("session smoke alpha");
    await waitForTranscript("Session smoke answer.");
    await waitForIdle();
    await submitComposer("/new");
    await browser.waitUntil(async () => !(await transcriptText()).includes("Session smoke answer."), {
      timeout: 5_000,
      timeoutMsg: "/new did not start an empty conversation",
    });

    // Rename the seeded session; the new name survives closing the list.
    await openSessionList();
    const titles = await sessionRowTitles();
    const index = titles.findIndex((title) => title.toLowerCase().includes("session smoke alpha"));
    if (index < 0) throw new Error(`the seeded session is not in the list: ${JSON.stringify(titles)}`);
    // One page call: the inline input commits on blur, so a WebDriver focus
    // change between steps would commit the old name.
    await browser.execute(
      (rowIndex, nextName) => {
        const row = document.querySelectorAll<HTMLElement>(".agentic-chat-session-row")[rowIndex];
        const rename = row?.querySelector<HTMLButtonElement>(".agentic-chat-session-rename");
        if (!rename) throw new Error("session rename button not found");
        rename.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        rename.click();
        const input = row.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input");
        if (!input) throw new Error("session rename input not created");
        input.value = nextName;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      },
      index,
      "Smoke renamed session",
    );
    await browser.waitUntil(async () => (await sessionRowTitles()).includes("Smoke renamed session"), {
      timeout: 5_000,
      timeoutMsg: "the renamed title did not render",
    });

    // Open it: the list closes and the old transcript comes back.
    const openIndex = (await sessionRowTitles()).indexOf("Smoke renamed session");
    expect(openIndex).toBeGreaterThanOrEqual(0);
    await (await $$(".agentic-chat-session-row .agentic-chat-session-main"))[openIndex].click();
    await $(".agentic-chat-session-list").waitForExist({ reverse: true, timeout: 5_000 });
    await waitForTranscript("Session smoke answer.", 5_000);

    // Delete it: it is gone after the list reopens.
    await submitComposer("/new");
    await openSessionList();
    const deleteIndex = (await sessionRowTitles()).indexOf("Smoke renamed session");
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    await (await $$(".agentic-chat-session-row"))[deleteIndex].$(".agentic-chat-session-delete").click();
    await confirmSessionDelete();
    await browser.waitUntil(async () => !(await sessionRowTitles()).includes("Smoke renamed session"), {
      timeout: 5_000,
      timeoutMsg: "the deleted session row stayed in the list",
    });
    await closeSessionList();
    await openSessionList();
    expect(await sessionRowTitles()).not.toContain("Smoke renamed session");
    await closeSessionList();
  });

  it("puts selected editor lines into the composer and sends nothing", async function () {
    const path = "Notes/Send To Chat.md";
    await openChat();
    await browser.executeObsidian(async ({ app, obsidian }, notePath) => {
      if (!app.vault.getAbstractFileByPath("Notes")) await app.vault.createFolder("Notes");
      const body = "one\ntwo\nthree\n";
      const existing = app.vault.getAbstractFileByPath(notePath);
      const file = existing instanceof obsidian.TFile ? existing : await app.vault.create(notePath, body);
      if (existing instanceof obsidian.TFile) await app.vault.modify(existing, body);
      const leaf = app.workspace.getLeaf(false);
      await leaf.openFile(file);
      app.workspace.setActiveLeaf(leaf, { focus: true });
      const view = leaf.view;
      if (!(view instanceof obsidian.MarkdownView)) throw new Error("Note did not open in a Markdown view");
      await view.setState({ mode: "source", source: false }, { history: false });
      view.editor.focus();
      view.editor.setSelection({ line: 1, ch: 0 }, { line: 2, ch: 5 });
    }, path);
    const messagesBefore = await $('[data-ac="messages"]').getText();
    await browser.executeObsidianCommand("agentic-chat:send-to-chat");
    await browser.waitUntil(
      async () =>
        (await browser.execute(() =>
          Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-chip-label")).map((el) => el.innerText),
        )).includes(`${path}:2-3`),
      { timeout: 5_000, timeoutMsg: "the selection chip with its line range never appeared" },
    );
    expect(await $('[data-ac="messages"]').getText()).toBe(messagesBefore);
    await browser.execute((label) => {
      for (const chip of Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-chip"))) {
        if (chip.querySelector<HTMLElement>(".agentic-chat-chip-label")?.innerText !== label) continue;
        chip.querySelector<HTMLElement>(".agentic-chat-chip-remove")?.click();
      }
    }, `${path}:2-3`);
    await trashPaths([path]);
  });

  it("renders the /sta autocomplete menu above the input card, fully visible", async function () {
    await openChat();
    await browser.execute((text) => {
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]');
      if (!textarea) throw new Error("agentic-chat composer is not mounted");
      textarea.focus();
      textarea.value = text;
      textarea.setSelectionRange(text.length, text.length);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }, "/sta");
    const menu = await $(".agentic-chat-autocomplete");
    await menu.waitForDisplayed({ timeout: 5_000 });

    const geometry = await browser.execute(() => {
      const menuEl = document.querySelector<HTMLElement>(".agentic-chat-autocomplete");
      const fieldEl = document.querySelector<HTMLElement>('[data-ac="composer-card"]');
      if (!menuEl || !fieldEl) throw new Error("autocomplete menu or input card is missing");
      const menuRect = menuEl.getBoundingClientRect();
      const fieldRect = fieldEl.getBoundingClientRect();
      // The menu's center must hit the menu itself, not a covering pane.
      const hit = document.elementFromPoint(menuRect.left + menuRect.width / 2, menuRect.top + menuRect.height / 2);
      return {
        rows: menuEl.querySelectorAll(".agentic-chat-autocomplete-item").length,
        menuBottom: menuRect.bottom,
        menuHeight: menuRect.height,
        menuWidth: menuRect.width,
        fieldTop: fieldRect.top,
        hitInsideMenu: Boolean(hit && menuEl.contains(hit)),
      };
    });
    expect(geometry.rows).toBeGreaterThan(0);
    expect(geometry.menuHeight).toBeGreaterThan(0);
    expect(geometry.menuWidth).toBeGreaterThan(0);
    // The card clips with `overflow: hidden`: the menu must sit above it.
    expect(geometry.menuBottom).toBeLessThanOrEqual(geometry.fieldTop + 2);
    expect(geometry.hitInsideMenu).toBe(true);
    await browser.execute(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]');
      if (!textarea) return;
      textarea.value = "";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
});
