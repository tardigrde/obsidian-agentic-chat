import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { createDeleteTool, createRenameTool } from "../../../src/tools/vault/write-tools";

// M1: Stop ends the run (docs/guide/usage.md: "Stop ends the turn"). A tool
// that receives an aborted signal must not start the next unit of mutating
// work, as search and the PDF importer already do between units.
function folderWithFiles() {
  const files = new Map<string, TFile>();
  const folders = new Map<string, TFolder>();
  const root = new TFolder();
  root.path = "/";
  root.children = [];
  folders.set("/", root);
  const folder = new TFolder();
  folder.path = "Full";
  folder.name = "Full";
  folder.parent = root;
  folder.children = [];
  root.children.push(folder);
  folders.set("Full", folder);
  for (const name of ["A.md", "B.md", "C.md"]) {
    const file = new TFile();
    file.path = `Full/${name}`;
    file.name = name;
    file.parent = folder;
    folder.children.push(file);
    files.set(file.path, file);
  }
  return { files, folders, folder };
}

describe("M1 mutating tools honour Stop", () => {
  it.fails("A08-M1: recursive delete stops between entries after Stop", async () => {
    const { files, folders } = folderWithFiles();
    const controller = new AbortController();
    const trashed: string[] = [];
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => files.get(path) ?? folders.get(path) ?? null,
        getFileByPath: (path: string) => files.get(path) ?? null,
        getAllLoadedFiles: () => [...folders.values(), ...files.values()],
        getFiles: () => [...files.values()],
        adapter: {},
      },
      fileManager: {
        trashFile: async (entry: TFile | TFolder) => {
          trashed.push(entry.path);
          if (entry instanceof TFile) files.delete(entry.path);
          else folders.delete(entry.path);
          const siblings = entry.parent?.children;
          const at = siblings?.indexOf(entry) ?? -1;
          if (siblings && at >= 0) siblings.splice(at, 1);
          controller.abort();
        },
      },
    } as unknown as App;

    const tool = createDeleteTool(app, () => false);
    await expect(
      tool.execute("del-1", { path: "Full", recursive: true }, controller.signal),
    ).rejects.toThrow(/abort/i);
    // Only the entry already in flight moved; the rest stayed.
    expect(trashed).toEqual(["Full/A.md"]);
    expect(files.has("Full/B.md")).toBe(true);
    expect(files.has("Full/C.md")).toBe(true);
  });

  it.fails("A08-M1: rename with an already-aborted signal writes nothing", async () => {
    const file = new TFile();
    file.path = "Note.md";
    file.name = "Note.md";
    const renamed: string[] = [];
    let alwaysUpdateLinks = false;
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === "Note.md" ? file : null),
        getFileByPath: (path: string) => (path === "Note.md" ? file : null),
        getAllLoadedFiles: () => [file],
        getFiles: () => [file],
        getConfig: () => alwaysUpdateLinks,
        setConfig: (_key: string, value: unknown) => {
          alwaysUpdateLinks = value === true;
        },
        adapter: {
          list: async () => {
            throw new Error("no folders");
          },
        },
      },
      fileManager: {
        renameFile: async (_f: TFile, newPath: string) => {
          renamed.push(newPath);
        },
      },
    } as unknown as App;

    const controller = new AbortController();
    controller.abort();
    const tool = createRenameTool(app, () => false);
    await expect(
      tool.execute("ren-1", { path: "Note.md", newPath: "Moved.md" }, controller.signal),
    ).rejects.toThrow(/abort/i);
    expect(renamed).toEqual([]);
  });
});
