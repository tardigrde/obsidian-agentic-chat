import { describe, expect, it } from "vitest";
import { callEffect } from "../../../src/agent/auto-effect";
import type { AutoVerdict } from "../../../src/agent/auto-judge";
import { AgentToolCallController } from "../../../src/agent/tool-call-controller";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";
import { FakeVault } from "../../helpers/fake-vault";

/**
 * What Auto tells the decision model about a call on a note that this chat made
 * (ADR 0020). The calls go through the real gate, so its undo log is the source.
 */

const YES: AutoVerdict = { allowed: true };
const NEW = "creates a new note";
const REPLACES = "replaces the whole content of an existing note";
const NOBODY = "that the assistant created in this chat and that nobody else has changed; /undo brings the old text back";
const OWN_EDIT = `changes a note ${NOBODY}`;

function chat() {
  const vault = new FakeVault();
  const app = { vault, fileManager: { renameFile: (file: never, to: string) => vault.rename(file, to), trashFile: (file: never) => vault.trash(file) } } as never;
  const effects: (string | undefined)[] = [];
  const controller = new AgentToolCallController({
    app,
    getSettings: () => DEFAULT_SETTINGS,
    getMode: () => "auto",
    confirmToolCall: async () => ({ approved: true, remember: false }),
    checkCall: async (call) => {
      effects.push(await callEffect(app, call, call.changes));
      return YES;
    },
    getTools: () => [],
    isPathIgnored: () => false,
    onUndoApplied: () => {},
    subagentRegistry: new SubagentRegistry(),
  });
  let id = 0;
  /** One call through the gate: what it says about the call, and then the change itself. */
  async function call(name: string, args: Record<string, unknown>, change: () => Promise<unknown>): Promise<string | undefined> {
    const toolCall = { id: `call-${++id}`, name };
    await controller.beforeToolCall({ toolCall, args });
    await change();
    await controller.afterToolCall({ toolCall, isError: false, result: { details: {} } });
    return effects.at(-1);
  }
  const put = async (path: string, content: string): Promise<void> => {
    const old = vault.getFileByPath(path);
    await (old ? vault.process(old, () => content) : vault.create(path, content));
  };
  const write = (path: string, content: string) => call("write", { path, content }, () => put(path, content));
  const edit = async (path: string, oldText: string, newText: string) => {
    const text = await vault.read(vault.getFileByPath(path)!);
    return await call("edit", { path, edits: [{ oldText, newText }] }, () => put(path, text.replace(oldText, newText)));
  };
  return { vault, controller, call, put, write, edit };
}

describe("Auto mode: a note that the assistant made in this chat", () => {
  it("says so, and names the text that a new version drops", async () => {
    const { write, edit } = chat();
    expect(await write("Story.md", "# Story\nBram ran. He sat down!\nThe end.")).toBe(NEW);
    expect(await edit("Story.md", "Bram", "Olga")).toBe(OWN_EDIT);
    expect(await write("Story.md", "# Story\nOlga ran.\nThe end.")).toBe(`replaces a note ${NOBODY}. Text that is no longer in the note: ["He sat down!"]`);
    expect(await write("Story.md", "# Story\nOlga ran.\nThe end.\nReally.")).toBe(`replaces a note ${NOBODY}. No text is removed.`);
    await write("Song.md", "La la. Hey. La la. La la.");
    expect(await write("Song.md", "La la. Hey.")).toBe(`replaces a note ${NOBODY}. Text that is no longer in the note: ["La la.","La la."]`);
  });

  it("keeps a note of the user an existing note, also after the assistant wrote it", async () => {
    const { write, edit, put } = chat();
    await put("Mine.md", "my text");
    expect(await edit("Mine.md", "my", "your")).toBeUndefined();
    expect(await write("Mine.md", "new text")).toBe(REPLACES);
    expect(await write("Mine.md", "newer text")).toBe(REPLACES);
  });

  it("stops at the first change from outside, also when a later call kept that change", async () => {
    const { write, edit, put } = chat();
    await write("Plan.md", "One.");
    await put("Plan.md", "One.\nMy own line.");
    expect(await write("Plan.md", "One.\nMy own line.\nTwo.")).toBe(REPLACES);
    expect(await edit("Plan.md", "Two.", "Three.")).toBeUndefined();
    expect(await write("Plan.md", "Three.")).toBe(REPLACES);
  });

  it("reads the note itself, not a copy that Obsidian has not refreshed yet", async () => {
    const { vault, controller, write, put } = chat();
    await write("Plan.md", "One.");
    vault.cachedRead = async () => "One.";
    await put("Plan.md", "One.\nMy own line.");
    expect(await write("Plan.md", "Two.")).toBe(REPLACES);
    expect(await write("Plan.md", "Three.")).toBe(REPLACES);
    await controller.undoLastChange();
    await controller.undoLastChange();
    expect(vault.contentOf("Plan.md")).toBe("One.\nMy own line.");
  });

  it("still says that a note is replaced when its text cannot be read", async () => {
    const { vault, write } = chat();
    await write("Plan.md", "One.");
    vault.read = async () => { throw new Error("locked"); };
    expect(await write("Plan.md", "Two.")).toBe(REPLACES);
  });

  it("knows a note by its name in either spelling of an accent", async () => {
    const { vault, call, write, edit } = chat();
    const nfd = "Kávé.md".normalize("NFD"), nfc = "Kávé.md".normalize("NFC");
    await write("A.md", "One.");
    await call("rename", { path: "A.md", newPath: nfd }, () => vault.rename(vault.getFileByPath("A.md")!, nfc));
    expect(await edit(nfc, "One", "Two")).toBe(OWN_EDIT);
  });

  it("follows a rename, and ends with a delete or an undo", async () => {
    const { vault, controller, call, write, edit, put } = chat();
    await write("A.md", "One.");
    await call("rename", { path: "A.md", newPath: "B.md" }, () => vault.rename(vault.getFileByPath("A.md")!, "B.md"));
    expect(await edit("B.md", "One", "Two")).toBe(OWN_EDIT);
    await put("A.md", "The user's.");
    expect(await write("A.md", "Other.")).toBe(REPLACES);
    await call("delete", { path: "B.md" }, () => vault.trash(vault.getFileByPath("B.md")!));
    await put("B.md", "The user's.");
    expect(await write("B.md", "Other.")).toBe(REPLACES);

    await write("C.md", "One.");
    expect(await controller.undoLastChange()).toContain("C.md");
    expect(vault.getFileByPath("C.md")).toBeNull();
    await put("C.md", "One.");
    expect(await write("C.md", "Other.")).toBe(REPLACES);
  });

  it("follows a note through a rename or a delete of its folder", async () => {
    const { vault, call, write, edit, put } = chat();
    const note = (path: string) => vault.getFileByPath(path)!;
    await write("Drafts/A.md", "One.");
    await call("rename", { path: "Drafts", newPath: "Done" }, () => vault.rename(note("Drafts/A.md"), "Done/A.md"));
    expect(await edit("Done/A.md", "One", "Two")).toBe(OWN_EDIT);
    await put("Drafts/A.md", "One.");
    expect(await write("Drafts/A.md", "Other.")).toBe(REPLACES);
    await call("delete", { path: "Done", recursive: true }, () => vault.trash(note("Done/A.md")));
    await put("Done/A.md", "Two.");
    expect(await write("Done/A.md", "Other.")).toBe(REPLACES);
  });

  it("knows nothing about the notes of an earlier chat", async () => {
    const { controller, write } = chat();
    await write("A.md", "One.");
    controller.clearSessionState();
    expect(await write("A.md", "Two.")).toBe(REPLACES);
  });
});
