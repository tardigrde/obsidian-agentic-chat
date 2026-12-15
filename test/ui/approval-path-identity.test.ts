import { afterEach, describe, expect, it } from "vitest";
import { ApprovalCard } from "../../src/ui/approval-card";
import { isVaultFolder, openVaultPath } from "../../src/ui/vault-open";
import type { ToolApprovalRequest } from "../../src/agent/tool-call-controller";
import { fakeApp, seedFile, settle, type FakeApp } from "./support/mount-chat-view";
import { shownNotices } from "./support/obsidian-dom";

/**
 * G1 (vault path identity), UI rows. The vault stores NFC paths; the model may
 * send the NFD spelling. The tool layer heals this (findVaultEntry,
 * findVaultFile), so the approval card must preview the exact change (APPR-2)
 * and the step links must open the real entry. Both go through findVaultEntry.
 *
 * The rows of fixed bugs carry the finding id first; they were `it.fails` rows
 * until the fix. A04-M9, A05-M2 and A08-M2 are the same cause as A02-M6 and have
 * no rows of their own.
 */

const NOTE_NFC = "Notes/Café.md";
const NOTE_NFD = NOTE_NFC.normalize("NFD");
const FOLDER_NFC = "Café";
const FOLDER_NFD = FOLDER_NFC.normalize("NFD");

let card: ApprovalCard | null = null;

afterEach(() => {
  card?.stop();
  card?.el.remove();
  card = null;
  shownNotices.length = 0;
});

function ask(app: FakeApp, toolName: string, args: unknown): ApprovalCard {
  card = new ApprovalCard({ app: app.app, request: { label: toolName, toolName, args } as ToolApprovalRequest });
  document.body.appendChild(card.el);
  return card;
}

const summaries = () => Array.from(card?.el.querySelectorAll(".agentic-chat-approval-summary") ?? []).map((el) => el.textContent);
const title = () => card?.el.querySelector(".agentic-chat-approval-title")?.textContent;

describe("G1 today: the exact spelling previews the real change", () => {
  it("write over an existing note previews an edit", async () => {
    const app = fakeApp();
    await seedFile(app, NOTE_NFC, "old line\nsecond line");
    ask(app, "write", { path: NOTE_NFC, content: "new line\nsecond line" });
    await settle();
    expect(title()).toBe(`Edit ${NOTE_NFC}`);
    expect(summaries()).toEqual(["+1 −1"]);
  });

  it("an NFC note path opens the note", async () => {
    const app = fakeApp();
    await seedFile(app, NOTE_NFC, "x");
    openVaultPath(app.app, NOTE_NFC);
    expect(app.workspace.opened).toEqual([NOTE_NFC]);
  });
});

describe("G1 fixed: approval preview with an NFD path to an NFC note", () => {
  it("A02-M6: write previews an edit of the existing note, not a create", async () => {
    const app = fakeApp();
    await seedFile(app, NOTE_NFC, "old line\nsecond line");
    ask(app, "write", { path: NOTE_NFD, content: "new line\nsecond line" });
    await settle();
    expect(title()).toMatch(/^Edit /);
    expect(summaries()).toEqual(["+1 −1"]);
  });

  it("A02-M6: a ./ and backslash spelling of the NFD path still previews the edit", async () => {
    const app = fakeApp();
    await seedFile(app, NOTE_NFC, "old line\nsecond line");
    ask(app, "write", { path: `./Notes\\${"Café.md".normalize("NFD")}`, content: "new line\nsecond line" });
    await settle();
    expect(title()).toMatch(/^Edit /);
    expect(summaries()).toEqual(["+1 −1"]);
  });

  it("A02-M6: delete previews the real contents, not +0 −0", async () => {
    const app = fakeApp();
    await seedFile(app, NOTE_NFC, "old line\nsecond line");
    ask(app, "delete", { path: NOTE_NFD });
    await settle();
    expect(title()).toMatch(/^Move .* to trash$/);
    expect(summaries()).toEqual(["+0 −2"]);
  });

  it("A02-M6: edit previews the exact diff, not the raw arguments", async () => {
    const app = fakeApp();
    await seedFile(app, NOTE_NFC, "old line\nsecond line");
    ask(app, "edit", { path: NOTE_NFD, edits: [{ oldText: "old line", newText: "new line" }] });
    await settle();
    expect(summaries()).toEqual(["+1 −1"]);
    expect(card?.el.querySelector(".agentic-chat-approval-desc")).toBeNull();
  });
});

describe("G1 fixed: step links and chips with NFD paths", () => {
  it("A02-M12: an NFD folder path is still a folder, not a note link", async () => {
    const app = fakeApp();
    await seedFile(app, `${FOLDER_NFC}/inside.md`);
    expect(FOLDER_NFD).not.toBe(FOLDER_NFC);
    expect(isVaultFolder(app.app, FOLDER_NFD)).toBe(true);
    openVaultPath(app.app, FOLDER_NFD);
    expect(shownNotices).toEqual([`${FOLDER_NFC} is a folder.`]);
    expect(app.workspace.opened).toEqual([]);
  });

  it("A02-M12: an NFD note path opens the NFC note", async () => {
    const app = fakeApp();
    await seedFile(app, NOTE_NFC, "x");
    openVaultPath(app.app, NOTE_NFD);
    expect(app.workspace.opened).toEqual([NOTE_NFC]);
    expect(shownNotices).toEqual([]);
  });
});
