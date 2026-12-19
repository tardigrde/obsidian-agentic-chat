import { $, $$, browser, expect } from "@wdio/globals";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";
import { expectUserSees } from "../support/visible";
import { openChat, PENDING_APPROVAL, submitComposer, waitForIdle, waitForTranscript, allowApproval, alwaysAllowApproval, denyApproval, dismissOpenApproval, lastApprovalOutcome, noteExists, readNote, sendPrompt, waitForApproval } from "../support/chat";
import { held, text, tool, type FakeGateway, type GatewayTurn } from "../../support/fake-gateway";
import { closeGateway, useGateway } from "../support/wire";

/** A fresh gateway for one test: the next requests get these turns in order. The chat keeps running. */
let gateway: FakeGateway;
async function turns(list: GatewayTurn[]): Promise<void> {
  gateway = await useGateway(list, { newConversation: false });
}

const WRITE_NOTE_PATH = "E2E-Deterministic-Write.md";
const WRITE_NOTE_BODY = "deterministic write ok";
const EDIT_NOTE_PATH = "E2E-Deterministic-Edit.md";
const EDIT_BEFORE = "before edit";
const EDIT_AFTER = "after edit";
const DENIED_NOTE_PATH = "E2E-Deterministic-Denied.md";
const INSTRUCTIONS_PATH = "AGENTS.md";
const INSTRUCTIONS_BODY = "# Agent instructions\n- Prefer concise vault updates.";
const REMEMBER_DENY_PATH = "E2E-Remember-Deny.md";
const REMEMBER_DENY_SECOND_PATH = "E2E-Remember-Deny-Second.md";
const EMPTY_FOLDER_PATH = "E2E-Empty-Folder";
const FULL_FOLDER_PATH = "E2E-Full-Folder";
const HIDDEN_FOLDER_PATH = ".E2E-Hidden-Folder";
const LONG_ARGS_PATH = "E2E-Long-Args.md";
const REPEAT_APPROVAL_PATH = "E2E-Repeat-Approval.md";
const STOP_APPROVAL_NOTE_PATH = "E2E-Stop-Approval.md";
const LONG_DIFF_PATH = "E2E-Long-Diff.md";
const RELOAD_APPROVAL_PATH = "E2E-Reload-Approval.md";

async function runSlashCommand(command: string): Promise<void> {
  await sendPrompt(command);
}

async function cleanupNotes(): Promise<void> {
  await browser.executeObsidian(async ({ app, obsidian }, paths) => {
    for (const path of paths) {
      const file = app.vault.getAbstractFileByPath(path);
      if (file instanceof obsidian.TFile || file instanceof obsidian.TFolder) await app.vault.trash(file, true);
    }
    if (await app.vault.adapter.exists(paths[paths.length - 1] as string)) {
      await app.vault.adapter.rmdir(paths[paths.length - 1] as string, true);
    }
  }, [
    WRITE_NOTE_PATH,
    EDIT_NOTE_PATH,
    DENIED_NOTE_PATH,
    INSTRUCTIONS_PATH,
    REMEMBER_DENY_PATH,
    REMEMBER_DENY_SECOND_PATH,
    EMPTY_FOLDER_PATH,
    FULL_FOLDER_PATH,
    LONG_ARGS_PATH,
    REPEAT_APPROVAL_PATH,
    STOP_APPROVAL_NOTE_PATH,
    LONG_DIFF_PATH,
    RELOAD_APPROVAL_PATH,
    HIDDEN_FOLDER_PATH,
  ]);
}

/** No per-tool rows and Safe mode: every change asks. */
async function askForEveryChange(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { settings?: Record<string, unknown>; saveSettings?: () => Promise<void>; setMode?: (mode: string) => boolean }> };
    }).plugins?.plugins?.["agentic-chat"];
    if (!plugin?.settings) throw new Error("agentic-chat plugin not found");
    const settings = plugin.settings as { approval: { perTool: Record<string, string> } };
    settings.approval.perTool = {};
    await plugin.saveSettings?.();
    plugin.setMode?.("safe");
  });
}

async function perToolApproval(toolName: string): Promise<string | undefined> {
  return await browser.executeObsidian(async ({ app }, name) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> }> };
    }).plugins?.plugins?.["agentic-chat"];
    const settings = plugin?.settings as
      | {
          approval?: { perTool?: Record<string, string> };
        }
      | undefined;
    return settings?.approval?.perTool?.[name];
  }, toolName);
}

describe("agentic-chat deterministic approvals", function () {
  before(async function () {
    await cleanupNotes();
    await turns([]);
  });

  beforeEach(async function () {
    expect(await $(PENDING_APPROVAL).isExisting()).toBe(false);
  });

  afterEach(async function () {
    // Unblock a held turn even when the test fails before its edit step.
    try {
      gateway.release();
    } catch {
      // Nothing was held: the normal case.
    }
    // A failed test can leave an approval card pending. Settle it here so the
    // next test fails on its own assertion, not on an intercepted click.
    await dismissOpenApproval();
    await browser
      .waitUntil(async () => !(await $('[data-ac="stop"]').isDisplayed()), { timeout: 5_000 })
      .catch(() => {});
  });

  it("asks before a scripted write and undo removes the created note", async function () {
    await turns([
      tool("write", { path: WRITE_NOTE_PATH, content: WRITE_NOTE_BODY }, { id: "e2e-write" }),
      text("Wrote the deterministic note."),
    ]);
    await sendPrompt("scripted write deterministic note");
    await allowApproval();

    await browser.waitUntil(async () => await noteExists(WRITE_NOTE_PATH), {
      timeout: 10_000,
      timeoutMsg: "approved scripted write never appeared in the vault",
    });
    expect(await readNote(WRITE_NOTE_PATH)).toContain(WRITE_NOTE_BODY);

    await runSlashCommand("/undo");
    await browser.waitUntil(async () => !(await noteExists(WRITE_NOTE_PATH)), {
      timeout: 10_000,
      timeoutMsg: "undo did not remove the scripted write",
    });
    expect(gateway.chatRequests).toHaveLength(2);
  });

  it("asks before a scripted edit and undo restores the prior text", async function () {
    await turns([
      tool("edit", {
        path: EDIT_NOTE_PATH,
        edits: [{ oldText: EDIT_BEFORE, newText: EDIT_AFTER }],
      }, { id: "e2e-edit" }),
      text("Edited the deterministic note."),
    ]);
    await browser.executeObsidian(async ({ app, obsidian }, note) => {
      const existing = app.vault.getAbstractFileByPath(note.path);
      if (existing instanceof obsidian.TFile) await app.vault.modify(existing, note.before);
      else await app.vault.create(note.path, note.before);
    }, { path: EDIT_NOTE_PATH, before: EDIT_BEFORE });

    await sendPrompt("scripted edit deterministic note");
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const add = document.querySelector<HTMLElement>(".agentic-chat-approval-diff-line.is-add");
          const remove = document.querySelector<HTMLElement>(".agentic-chat-approval-diff-line.is-remove");
          return Boolean(add && remove);
        }),
      { timeout: 5_000, timeoutMsg: "approval diff did not render add/remove lines" },
    );
    const diffStyles = await browser.execute(() => {
      const add = document.querySelector<HTMLElement>(".agentic-chat-approval-diff-line.is-add");
      const remove = document.querySelector<HTMLElement>(".agentic-chat-approval-diff-line.is-remove");
      if (!add || !remove) throw new Error("approval diff lines missing");
      const addStyle = getComputedStyle(add);
      const removeStyle = getComputedStyle(remove);
      return {
        addColor: addStyle.color,
        removeColor: removeStyle.color,
        addBackground: addStyle.backgroundColor,
        removeBackground: removeStyle.backgroundColor,
      };
    });
    // As in the design: normal text on both tints (status-coloured text on its
    // own tint fails contrast); the tint and the +/- carry the meaning.
    expect(diffStyles.addColor).toBe(diffStyles.removeColor);
    expect(diffStyles.addBackground).not.toBe(diffStyles.removeBackground);
    await allowApproval();

    await browser.waitUntil(async () => (await readNote(EDIT_NOTE_PATH)).includes(EDIT_AFTER), {
      timeout: 10_000,
      timeoutMsg: "approved scripted edit never updated the note",
    });

    await runSlashCommand("/undo");
    await browser.waitUntil(
      async () => {
        const body = await readNote(EDIT_NOTE_PATH);
        return body.includes(EDIT_BEFORE) && !body.includes(EDIT_AFTER);
      },
      { timeout: 10_000, timeoutMsg: "undo did not restore the pre-edit note body" },
    );
    expect(gateway.chatRequests).toHaveLength(2);
  });

  it("continues after a denied scripted write without creating the note", async function () {
    await turns([
      tool("write", {
        path: DENIED_NOTE_PATH,
        content: "should not be written",
      }, { id: "e2e-denied-write" }),
      text("The denied write was not applied."),
    ]);
    await sendPrompt("scripted denied write");
    await denyApproval();

    await expect($('[data-ac="messages"]')).toHaveText(/The denied write was not applied/);
    expect(await noteExists(DENIED_NOTE_PATH)).toBe(false);
    expect(gateway.chatRequests).toHaveLength(2);
    // A denied call never ran: the activity row does not count it as failed.
    const fail = await $$(".agentic-chat-activity-fail").map((el) => el.getText());
    expect(fail.join(" ")).not.toContain("failed");
  });

  it("a delete of a note that is not there shows no approval card, only the failure (precheck)", async function () {
    await turns([
      tool("delete", { path: "E2E-Not-There.md" }, { id: "e2e-missing-delete" }),
      text("That note was not there."),
    ]);
    await sendPrompt("scripted delete of a missing note");
    await expect($('[data-ac="messages"]')).toHaveText(/That note was not there/);
    await expectUserSees('[data-ac="messages"]');
    // The card never showed: the user was not asked to approve a call that must fail.
    expect(await $(PENDING_APPROVAL).isExisting()).toBe(false);
    expect(gateway.chatRequests).toHaveLength(2);
    // What the user reads on the step row: the reason, as a failure. No setting blocked it.
    await browser.execute(() =>
      document.querySelectorAll<HTMLElement>(".agentic-chat-activity-head").forEach((head) => {
        if (head.getAttribute("aria-expanded") !== "true") head.click();
      }),
    );
    const rowText = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-activity"))
        .map((row) => row.innerText)
        .join(" "),
    );
    expect(rowText).toContain("File or folder not found: E2E-Not-There.md");
    expect(rowText).not.toContain("Blocked by your settings");
    const failed = await $$(".agentic-chat-activity-fail").map((el) => el.getText());
    expect(failed.join(" ")).toContain("1 failed");
  });

  it("captures # composer text into standing instructions through approval", async function () {
    await turns([
      tool("write", {
        path: INSTRUCTIONS_PATH,
        content: INSTRUCTIONS_BODY,
      }, { id: "e2e-instruction-write" }),
      text("Saved the standing instruction."),
    ]);
    await sendPrompt("# Prefer concise vault updates.");
    await allowApproval();
    await browser.waitUntil(
      async () => (await $('[data-ac="messages"]').getText()).includes("Saved the standing instruction."),
      { timeout: 8_000, timeoutMsg: "instruction capture final response did not render" },
    );

    expect(await readNote(INSTRUCTIONS_PATH)).toBe(INSTRUCTIONS_BODY);
  });

  it("Allow in this chat stops asking in this chat only, and never writes settings (A5)", async function () {
    await turns([
      tool("write", {
        path: REMEMBER_DENY_PATH,
        content: "first remembered write",
      }, { id: "e2e-remember-allow-write" }),
      text("Remembered the allow decision."),
      tool("write", {
        path: REMEMBER_DENY_SECOND_PATH,
        content: "second write without asking",
      }, { id: "e2e-remember-allow-write-second" }),
      text("Wrote again without asking."),
      tool("write", {
        path: REMEMBER_DENY_SECOND_PATH,
        content: "new chat asks again",
      }, { id: "e2e-remember-allow-new-chat" }),
      text("The new chat asked again."),
    ]);
    await sendPrompt("scripted remember allowed write");
    await alwaysAllowApproval();
    expect(await lastApprovalOutcome()).toBe("always");
    await expect($('[data-ac="messages"]')).toHaveText(/Remembered the allow decision/);
    expect(await perToolApproval("write")).toBeFalsy();

    await sendPrompt("scripted remember allowed write again");
    // The chat grant answers without a card; wait for the final turn.
    await expect($('[data-ac="messages"]')).toHaveText(/Wrote again without asking/);
    expect(await $(PENDING_APPROVAL).isExisting()).toBe(false);
    expect(await readNote(REMEMBER_DENY_SECOND_PATH)).toBe("second write without asking");

    // A new chat starts with no grants: the same tool asks again.
    await sendPrompt("/new");
    await browser.waitUntil(async () => !(await $('[data-ac="messages"]').getText()).includes("Wrote again without asking"), {
      timeout: 5_000,
      timeoutMsg: "/new did not start a new chat",
    });
    await sendPrompt("scripted write in a new chat");
    await waitForApproval();
    await allowApproval();
    await expect($('[data-ac="messages"]')).toHaveText(/The new chat asked again/);
    expect(await perToolApproval("write")).toBeFalsy();
  });

  it("keeps a plain queued message editable until the active turn finishes", async function () {
    await turns([
      held(text("Initial queued answer.")),
      text("Queued answer used the edited draft."),
    ]);
    await sendPrompt("scripted queue initial");
    // U4: an empty draft shows Stop in the round button's place.
    await browser.waitUntil(
      async () => (await $('[data-ac="send"]').getAttribute("data-ac-state")) === "stop",
      { timeout: 5_000, timeoutMsg: "the round button did not switch to Stop" },
    );

    await sendPrompt("queued draft before edit");
    await browser.waitUntil(
      async () => (await $('[data-ac="send"]').getAttribute("data-ac-state")) === "update",
      { timeout: 5_000, timeoutMsg: "send button did not switch to update mode" },
    );
    const input = await $('[data-ac="composer-input"]');
    await input.setValue("queued draft after edit");
    expect(await input.getValue()).toBe("queued draft after edit");
    gateway.release();

    await browser.waitUntil(
      async () => (await $('[data-ac="messages"]').getText()).includes("Queued answer used the edited draft."),
      { timeout: 8_000, timeoutMsg: "queued scripted answer did not render" },
    );
    const transcript = await $('[data-ac="messages"]').getText();
    const firstPrompt = transcript.indexOf("scripted queue initial");
    const firstAnswer = transcript.indexOf("Initial queued answer.");
    const originalDraft = transcript.indexOf("queued draft before edit");
    const editedDraft = transcript.indexOf("queued draft after edit");
    const queuedAnswer = transcript.indexOf("Queued answer used the edited draft.");
    if (originalDraft !== -1 || !(firstPrompt < firstAnswer && firstAnswer < editedDraft && editedDraft < queuedAnswer)) {
      throw new Error(`queued transcript order was wrong:\n${transcript}`);
    }
  });

  it("can approve deleting an empty folder", async function () {
    await turns([
      tool("delete", { path: EMPTY_FOLDER_PATH }, { id: "e2e-delete-empty-folder" }),
      text("Deleted the empty folder."),
    ]);
    await askForEveryChange();
    await browser.executeObsidian(async ({ app }, path) => {
      if (!app.vault.getAbstractFileByPath(path)) await app.vault.createFolder(path);
    }, EMPTY_FOLDER_PATH);

    await sendPrompt("scripted delete empty folder");
    await allowApproval();

    await browser.waitUntil(async () => !(await noteExists(EMPTY_FOLDER_PATH)), {
      timeout: 10_000,
      timeoutMsg: "approved empty-folder delete did not remove the folder",
    });
    await expect($('[data-ac="messages"]')).toHaveText(/Deleted the empty folder/);
    expect(gateway.chatRequests).toHaveLength(2);
  });

  it("previews a recursive folder delete with its item count and recursive flag", async function () {
    await turns([
      tool("delete", { path: FULL_FOLDER_PATH, recursive: true }, { id: "e2e-delete-full-folder" }),
      text("Deleted the full folder."),
    ]);
    await askForEveryChange();
    await browser.executeObsidian(async ({ app }, path) => {
      await app.vault.createFolder(path);
      await app.vault.create(`${path}/One.md`, "one");
      await app.vault.create(`${path}/Two.md`, "two");
      await app.vault.adapter.write(`${path}/.hidden.md`, "hidden");
    }, FULL_FOLDER_PATH);

    await sendPrompt("scripted recursive delete");
    await waitForApproval();
    await expectUserSees('[data-ac="approval"] .agentic-chat-approval-summary');
    const summary = await browser.execute(
      () => document.querySelector('[data-ac="approval"] .agentic-chat-approval-summary')?.textContent ?? "",
    );
    expect(summary).toContain("3 items");
    expect(summary).toContain("recursive");
    await allowApproval();
    await browser.waitUntil(async () => !(await noteExists(FULL_FOLDER_PATH)), {
      timeout: 10_000,
      timeoutMsg: "approved recursive folder delete did not remove the folder",
    });
    await expect($('[data-ac="messages"]')).toHaveText(/Deleted the full folder/);
  });

  it("previews an unindexed dot-folder delete with its disk item count", async function () {
    await turns([
      tool("delete", { path: HIDDEN_FOLDER_PATH, recursive: true }, { id: "e2e-delete-hidden-folder" }),
      text("Deleted the hidden folder."),
    ]);
    await askForEveryChange();
    await browser.executeObsidian(async ({ app }, path) => {
      await app.vault.adapter.mkdir(path);
      await app.vault.adapter.write(`${path}/secret.md`, "hidden");
    }, HIDDEN_FOLDER_PATH);

    await sendPrompt("scripted hidden folder delete");
    await waitForApproval();
    await expectUserSees('[data-ac="approval"] .agentic-chat-approval-summary');
    const summary = await browser.execute(
      () => document.querySelector('[data-ac="approval"] .agentic-chat-approval-summary')?.textContent ?? "",
    );
    expect(summary).toContain("1 item");
    expect(summary).toContain("recursive");
    await allowApproval();
    await browser.waitUntil(
      async () =>
        await browser.executeObsidian(async ({ app }, path) => !(await app.vault.adapter.exists(path)), HIDDEN_FOLDER_PATH),
      { timeout: 10_000, timeoutMsg: "approved hidden folder delete did not remove the folder" },
    );
    await expect($('[data-ac="messages"]')).toHaveText(/Deleted the hidden folder/);
  });

  it("shows the whole argument list of a long non-preview call", async function () {
    await turns([
      tool(
        "set_properties",
        {
          path: LONG_ARGS_PATH,
          properties: { long: "a".repeat(2_500), last: "LATER_ARGUMENT_VISIBLE" },
        },
        { id: "e2e-long-args" },
      ),
      text("This turn stops before the property update."),
    ]);
    await askForEveryChange();
    await browser.executeObsidian(async ({ app }, path) => {
      if (!app.vault.getAbstractFileByPath(path)) await app.vault.create(path, "---\ntitle: E2E\n---\n");
    }, LONG_ARGS_PATH);
    await sendPrompt("scripted set properties with long arguments");
    await waitForApproval();
    await expectUserSees('[data-ac="approval"] .agentic-chat-approval-args');
    const argsText = await browser.execute(
      () => document.querySelector('[data-ac="approval"] .agentic-chat-approval-args')?.textContent ?? "",
    );
    expect(argsText).toContain("LATER_ARGUMENT_VISIBLE");
    expect(argsText.length).toBeGreaterThan(2_500);
    await $('[data-ac="stop"]').click();
    await $(PENDING_APPROVAL).waitForExist({ reverse: true, timeout: 5_000 });
    await waitForIdle();
    expect(await readNote(LONG_ARGS_PATH)).not.toContain("LATER_ARGUMENT_VISIBLE");
  });

  it("ignores a repeated or composing Enter on an approval card", async function () {
    await turns([
      tool("write", { path: REPEAT_APPROVAL_PATH, content: "must not be written" }, { id: "e2e-repeat-enter" }),
      text("This turn is denied."),
    ]);
    await askForEveryChange();
    await sendPrompt("scripted write with repeated Enter");
    await waitForApproval();
    await expectUserSees(PENDING_APPROVAL);
    const stillOpen = await browser.execute((selector) => {
      const card = document.querySelector<HTMLElement>(selector);
      if (!card) return false;
      card.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true }));
      card.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
      return document.querySelector(selector) !== null;
    }, PENDING_APPROVAL);
    expect(stillOpen).toBe(true);
    expect(await noteExists(REPEAT_APPROVAL_PATH)).toBe(false);
    await denyApproval();
    await waitForIdle();
    expect(await noteExists(REPEAT_APPROVAL_PATH)).toBe(false);
  });

  it("resolves the approval card as stopped when the user stops the turn", async function () {
    await turns([
      tool("write", {
        path: STOP_APPROVAL_NOTE_PATH,
        content: "should not be written after stop",
      }, { id: "e2e-stop-approval" }),
      text("This turn should not run."),
    ]);
    await askForEveryChange();
    await sendPrompt("scripted write that will be stopped");

    await waitForApproval();
    // The card is inline (no modal) and the composer's Stop is in reach.
    expect(await $(".modal-container").isExisting()).toBe(false);
    await $('[data-ac="stop"]').click();

    await $(PENDING_APPROVAL).waitForExist({ reverse: true, timeout: 5_000 });
    expect(await lastApprovalOutcome()).toBe("stopped");
    await browser.waitUntil(
      async () => !(await $('[data-ac="stop"]').isDisplayed()),
      { timeout: 5_000, timeoutMsg: "the stopped turn never settled" },
    );
    await browser.waitUntil(async () => !(await noteExists(STOP_APPROVAL_NOTE_PATH)), {
      timeout: 5_000,
      timeoutMsg: "a stopped approval still wrote its target note",
    });
    // The model was asked once (the tool call); the stopped turn never asked for the final answer.
    expect(gateway.chatRequests).toHaveLength(1);
  });

  it("pages a capped diff 100 lines per click (A02-M13)", async function () {
    const body = Array.from({ length: 600 }, (_, index) => `L${String(index + 1).padStart(3, "0")}`).join("\n");
    await turns([tool("write", { path: LONG_DIFF_PATH, content: body }, { id: "e2e-long-diff" }), text("Long note done.")]);
    await askForEveryChange();
    await sendPrompt("scripted write of a long note");
    await waitForApproval();
    const below = `${PENDING_APPROVAL} .agentic-chat-diff-expand`;
    const buttonText = async () =>
      await browser.execute((selector) => Array.from(document.querySelectorAll<HTMLElement>(selector)).map((el) => el.innerText).join("|"), below);
    const diffText = async () => await browser.execute((selector) => document.querySelector<HTMLElement>(selector)?.innerText ?? "", PENDING_APPROVAL);
    await browser.waitUntil(async () => (await buttonText()).includes("Show 100 more lines below"), {
      timeout: 5_000,
      timeoutMsg: "the capped diff did not offer 100 more lines",
    });
    expect(await diffText()).not.toContain("L500");
    await expectUserSees(below);
    await $(below).click();
    await browser.waitUntil(async () => (await diffText()).includes("L500"), {
      timeout: 5_000,
      timeoutMsg: "one click did not show the next 100 lines",
    });
    await denyApproval();
  });

  it("labels an approval that a plugin reload cut off as interrupted, not stopped by the user (C-failure-paths-8)", async function () {
    await turns([tool("write", { path: RELOAD_APPROVAL_PATH, content: "never written" }, { id: "e2e-reload-approval" }), text("Never asked.")]);
    await askForEveryChange();
    await submitComposer("/new");
    await sendPrompt("scripted write cut off by a reload");
    await waitForApproval();
    await browser.executeObsidian(async ({ app }) => {
      const plugins = (app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins;
      await plugins.disablePlugin("agentic-chat");
      await plugins.enablePlugin("agentic-chat");
    });
    await openChat();
    await waitForTranscript("scripted write cut off by a reload");
    await browser.execute(() => {
      for (const head of Array.from(document.querySelectorAll<HTMLElement>('[data-ac="activity-head"][aria-expanded="false"]'))) head.click();
    });
    expect(await lastApprovalOutcome()).toBe("interrupted");
    await browser.waitUntil(async () => (await $('[data-ac="messages"]').getText()).includes("Interrupted (reload)"), {
      timeout: 5_000,
      timeoutMsg: "the reloaded step does not say Interrupted (reload)",
    });
    expect(await $('[data-ac="messages"]').getText()).not.toContain("Stopped by you");
    expect(await noteExists(RELOAD_APPROVAL_PATH)).toBe(false);
  });

  it("allows with Enter and starts the deny with Esc", async function () {
    await turns([
      tool("write", { path: WRITE_NOTE_PATH, content: "enter allowed" }, { id: "e2e-enter-allow" }),
      text("Allowed by Enter."),
      tool("write", { path: DENIED_NOTE_PATH, content: "should not be written" }, { id: "e2e-esc-deny" }),
      text("Denied by Esc."),
    ]);
    await askForEveryChange();
    await sendPrompt("scripted enter allow");
    await waitForApproval();
    // The card takes focus when the composer is empty.
    await browser.waitUntil(
      async () => await browser.execute((selector) => document.activeElement === document.querySelector(selector), PENDING_APPROVAL),
      { timeout: 3_000, timeoutMsg: "the approval card did not take focus" },
    );
    await browser.keys("Enter");
    await $(PENDING_APPROVAL).waitForExist({ reverse: true, timeout: 5_000 });
    expect(await lastApprovalOutcome()).toBe("allowed");
    await expect($('[data-ac="messages"]')).toHaveText(/Allowed by Enter/);
    expect(await readNote(WRITE_NOTE_PATH)).toBe("enter allowed");

    await sendPrompt("scripted esc deny");
    await waitForApproval();
    await browser.waitUntil(
      async () => await browser.execute((selector) => document.activeElement === document.querySelector(selector), PENDING_APPROVAL),
      { timeout: 3_000, timeoutMsg: "the approval card did not take focus" },
    );
    await browser.keys("Escape");
    await browser.waitUntil(async () => (await $(PENDING_APPROVAL).getAttribute("data-ac-state")) === "deny-armed", {
      timeout: 3_000,
      timeoutMsg: "Esc did not arm the deny",
    });
    // Focus is in the reason field; Enter there confirms the deny.
    await browser.keys(["n", "o", "Enter"]);
    await $(PENDING_APPROVAL).waitForExist({ reverse: true, timeout: 5_000 });
    expect(await lastApprovalOutcome()).toBe("denied");
    await expect($('[data-ac="messages"]')).toHaveText(/Denied by Esc/);
    expect(await noteExists(DENIED_NOTE_PATH)).toBe(false);
  });

  after(async function () {
    await closeGateway();
    await cleanupNotes();
  });
});

describe("path rules before approval", function () {
  before(async function () {
    gateway = await useGateway(
      [tool("write", { path: "../outside.md", content: "x" }, { id: "call-outside" }), text("Not written.")],
      { newConversation: false },
    );
  });

  after(async function () {
    await closeGateway();
  });

  it("refuses a path outside the vault before any card, and the model gets the real error (A4, A13)", async () => {
    await submitComposer("write outside the vault");
    await waitForTranscript("Not written.");
    await waitForIdle();
    expect(await $(PENDING_APPROVAL).isExisting()).toBe(false);
    // The model's call failed: the row counts it, and its error is the path rule.
    const failed = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-activity-fail")).map((el) => el.innerText.trim()).join("|"),
    );
    expect(failed).toContain("1 failed");
    // The model was told why: the follow-up request carries the refusal as the tool result.
    const followUp = JSON.stringify(gateway.chatRequests[1]?.body?.messages);
    expect(followUp).toContain("call-outside");
  });
});
