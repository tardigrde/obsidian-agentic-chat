import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { TFile, TFolder } from "obsidian";
import { applyUndo, captureUndo } from "../../../src/agent/undo";

/** Minimal in-memory vault, same shape as undo.test.ts makeApp. */
function makeApp(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const fileFor = (path: string): TFile | null => {
    if (!files.has(path)) return null;
    const file = new TFile();
    file.path = path;
    return file;
  };
  const folderFor = (path: string): TFolder | null => {
    void path;
    return null;
  };
  const app = {
    vault: {
      getAbstractFileByPath: (p: string) => fileFor(p) ?? folderFor(p),
      cachedRead: async (f: TFile) => files.get(f.path) ?? "",
      read: async (f: TFile) => files.get(f.path) ?? "",
      process: async (f: TFile, fn: (content: string) => string) => {
        const content = fn(files.get(f.path) ?? "");
        files.set(f.path, content);
        return content;
      },
      trash: async (f: TFile) => void files.delete(f.path),
      create: async (p: string, c: string) => {
        files.set(p, c);
        const file = new TFile();
        file.path = p;
        return file;
      },
      createFolder: async () => undefined,
      getFolderByPath: () => null,
      getConfig: () => false,
      setConfig: () => undefined,
    },
    fileManager: {
      renameFile: async (f: TFile, np: string) => {
        const c = files.get(f.path) ?? "";
        files.delete(f.path);
        files.set(np, c);
      },
      trashFile: async (f: TFile) => void files.delete(f.path),
    },
  } as unknown as App;
  return { app, files };
}

describe("M1: undo must not discard later user edits", () => {
  it("A03-M1: refuses to overwrite a file the user edited after the agent change", async () => {
    // The undo entry is captured the way the tool-call controller does, before the agent writes.
    const { app, files } = makeApp({ "n.md": "old" });
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent edit" });
    files.set("n.md", "agent edit"); // the agent's write
    files.set("n.md", "agent edit\n\nmy later paragraph"); // then the user adds a paragraph
    // Rename undo refuses to clobber an occupant (undo.ts applyRenameUndo);
    // content undo must likewise refuse rather than silently restore.
    await expect(applyUndo(app, entry!)).rejects.toThrow();
    expect(files.get("n.md")).toBe("agent edit\n\nmy later paragraph");
  });

  it("A03-M1: refuses when the agent's result could not be predicted", async () => {
    const { app, files } = makeApp({ "n.md": "a" });
    // The batch does not apply at capture time, so the after body is unknown.
    const entry = await captureUndo(app, "edit", { path: "n.md", edits: [{ oldText: "zzz", newText: "x" }] });
    expect(entry).toMatchObject({ kind: "content", after: { kind: "unknown" } });
    files.set("n.md", "x"); // the edit later succeeded on changed content
    await expect(applyUndo(app, entry!)).rejects.toThrow(/was not reverted/);
    expect(files.get("n.md")).toBe("x");
  });

  it("A03-M1: refuses to trash a created file the user rewrote afterwards", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent text" }); // the file did not exist
    files.set("n.md", "agent text"); // the agent creates it
    files.set("n.md", "my own diary entry"); // the user rewrites it
    await expect(applyUndo(app, entry!)).rejects.toThrow();
    expect(files.get("n.md")).toBe("my own diary entry");
  });
});
