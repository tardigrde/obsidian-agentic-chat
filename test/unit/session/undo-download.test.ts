import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { applyUndo, captureUndo, refreshUndoAfter, UndoRefusedError, type UndoEntry } from "../../../src/agent/undo";

/** A vault of bytes: a download is binary, so its undo must compare bytes, not text. */
function makeApp(): { app: App; files: Map<string, Uint8Array<ArrayBuffer>> } {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const fileFor = (path: string): TFile | null => (files.has(path) ? Object.assign(new TFile(), { path, name: path }) : null);
  const app = {
    vault: { getAbstractFileByPath: fileFor, readBinary: async (file: TFile) => files.get(file.path)?.slice().buffer },
    fileManager: { trashFile: async (file: TFile) => void files.delete(file.path) },
  } as unknown as App;
  return { app, files };
}

async function download(app: App, files: Map<string, Uint8Array<ArrayBuffer>>): Promise<UndoEntry> {
  const entry = await captureUndo(app, "download_file", { url: "https://example.com/a.png", path: "a.png" });
  if (!entry) throw new Error("expected a download to capture undo");
  files.set("a.png", new Uint8Array([137, 80, 255, 0]));
  await refreshUndoAfter(app, entry);
  return entry;
}

describe("undo of a download", () => {
  it("removes the file", async () => {
    const { app, files } = makeApp();
    const entry = await download(app, files);

    expect(await applyUndo(app, entry)).toContain("Removed the download a.png");
    expect(files.size).toBe(0);
  });

  it("finds a file that landed in a folder with another spelling", async () => {
    const { app, files } = makeApp();
    const folder = Object.assign(new TFolder(), { path: "Cafe\u{301}", name: "Cafe\u{301}", children: [] });
    const fileFor = app.vault.getAbstractFileByPath.bind(app.vault);
    Object.assign(app.vault, { getAbstractFileByPath: (path: string) => (path === folder.path ? folder : fileFor(path)), getAllFolders: () => [folder], getRoot: () => Object.assign(new TFolder(), { path: "/", children: [folder] }), getAllLoadedFiles: () => [folder] });
    const entry = await captureUndo(app, "download_file", { url: "https://example.com/a.png", path: "Caf\u{e9}/a.png" });
    if (!entry) throw new Error("expected a download to capture undo");
    files.set(`${folder.path}/a.png`, new Uint8Array([1, 2, 3]));
    await refreshUndoAfter(app, entry);

    await applyUndo(app, entry);
    expect(files.size).toBe(0);
  });

  it("keeps a file whose bytes changed since", async () => {
    const { app, files } = makeApp();
    const entry = await download(app, files);
    // Both byte pairs decode to the same replacement characters as text.
    files.set("a.png", new Uint8Array([137, 80, 254, 0]));

    await expect(applyUndo(app, entry)).rejects.toThrow(UndoRefusedError);
    expect(files.size).toBe(1);
  });
});
