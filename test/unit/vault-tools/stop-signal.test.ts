import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { createDeleteTool, createRenameTool } from "../../../src/tools/vault/write-tools";

/** Stop ends the run: a mutating tool does not start its next unit of work once the signal is aborted (A08-M1). */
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


function deleteApp(files: Map<string, TFile>, folders: Map<string, TFolder>, trashed: string[], onTrash?: (entry: TFile | TFolder) => void, adapter: object = {}, trashOption = "system") {
  return {
    vault: {
      getConfig: (key: string) => (key === "trashOption" ? trashOption : undefined),
      getAbstractFileByPath: (path: string) => files.get(path) ?? folders.get(path) ?? null,
      getFileByPath: (path: string) => files.get(path) ?? null,
      getAllLoadedFiles: () => [...folders.values(), ...files.values()],
      getFiles: () => [...files.values()],
      adapter,
    },
    fileManager: {
      trashFile: async (entry: TFile | TFolder) => {
        trashed.push(entry.path);
        if (entry instanceof TFile) files.delete(entry.path);
        else folders.delete(entry.path);
        const siblings = entry.parent?.children;
        const at = siblings?.indexOf(entry) ?? -1;
        if (siblings && at >= 0) siblings.splice(at, 1);
        onTrash?.(entry);
      },
    },
  } as unknown as App;
}

describe("A08-M1 Stop reaches every delete and rename step", () => {
  it("a delete that is already aborted trashes nothing and does not even look at the disk", async () => {
    const { files, folders } = folderWithFiles();
    const trashed: string[] = [];
    const looked: string[] = [];
    const adapter = {
      stat: async () => void looked.push("stat"),
      list: async () => void looked.push("list"),
    };
    const controller = new AbortController();
    controller.abort();
    const tool = createDeleteTool(deleteApp(files, folders, trashed, undefined, adapter), () => false);
    await expect(tool.execute("d", { path: "Full", recursive: true }, controller.signal)).rejects.toThrow(/abort/i);
    expect(trashed).toEqual([]);
    expect(looked).toEqual([]);
  });

  it("Stop part way through a permanent delete names the files that are already gone", async () => {
    const { files, folders } = folderWithFiles();
    const trashed: string[] = [];
    const controller = new AbortController();
    const app = deleteApp(files, folders, trashed, (entry) => {
      if (entry.path === "Full/A.md") controller.abort();
    }, {}, "none");
    const tool = createDeleteTool(app, () => false);
    await expect(tool.execute("d", { path: "Full", recursive: true }, controller.signal)).rejects.toThrow(
      /abort.*already deleted without trash: Full\/A\.md/i,
    );
    expect(trashed).toEqual(["Full/A.md"]);
  });

  it("the abort error lists every file already gone, and no list when the trash was used", async () => {
    const run = async (trashOption: string) => {
      const { files, folders } = folderWithFiles();
      const controller = new AbortController();
      const app = deleteApp(files, folders, [], (entry) => {
        if (entry.path === "Full/B.md") controller.abort();
      }, {}, trashOption);
      const tool = createDeleteTool(app, () => false);
      return tool.execute("d", { path: "Full", recursive: true }, controller.signal).then(
        () => "resolved",
        (error: Error) => error.message,
      );
    };
    expect(await run("none")).toBe("Aborted. Already deleted without trash: Full/A.md, Full/B.md.");
    expect(await run("system")).toBe("Aborted.");
  });

  it("Stop while a stale folder is inspected trashes nothing", async () => {
    const controller = new AbortController();
    const removed: string[] = [];
    let stats = 0;
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        getFileByPath: () => null,
        getAllLoadedFiles: () => [],
        getFiles: () => [],
        getConfig: () => "system",
        adapter: {
          exists: async () => true,
          // 1st stat: the tree check; 2nd: the stale delete's own inspection.
          stat: async () => {
            stats += 1;
            if (stats === 2) controller.abort();
            return { type: "file" };
          },
          list: async () => ({ files: [], folders: [] }),
          trashSystem: async (path: string) => void removed.push(path),
          trashLocal: async (path: string) => void removed.push(path),
          remove: async (path: string) => void removed.push(path),
        },
      },
    } as unknown as App;
    const tool = createDeleteTool(app, () => false);
    await expect(tool.execute("d", { path: ".stale/Old.md" }, controller.signal)).rejects.toThrow(/abort/i);
    expect(removed).toEqual([]);
  });

  it("a rename that waits behind another rename does not run after Stop", async () => {
    const make = (name: string) => {
      const file = new TFile();
      file.path = name;
      file.name = name;
      return file;
    };
    const first = make("First.md");
    const second = make("Second.md");
    const renamed: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => [first, second].find((f) => f.path === path) ?? null,
        getFileByPath: (path: string) => [first, second].find((f) => f.path === path) ?? null,
        getFolderByPath: () => null,
        getAllLoadedFiles: () => [first, second],
        getFiles: () => [first, second],
        getConfig: () => true,
        setConfig: () => undefined,
        adapter: {
          exists: async (path: string) => [first, second].some((file) => file.path === path),
          list: async () => ({ files: [], folders: [] }),
        },
      },
      fileManager: {
        renameFile: async (file: TFile, newPath: string) => {
          if (file === first) await gate;
          renamed.push(newPath);
        },
      },
    } as unknown as App;
    const tool = createRenameTool(app, () => false);
    const controller = new AbortController();
    const one = tool.execute("r1", { path: "First.md", newPath: "A.md" }, new AbortController().signal);
    const two = tool.execute("r2", { path: "Second.md", newPath: "B.md" }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    release();
    await one;
    await expect(two).rejects.toThrow(/abort/i);
    expect(renamed).toEqual(["A.md"]);
  });

  it("Stop while the last file is being trashed leaves the folder alone", async () => {
    const { files, folders } = folderWithFiles();
    const trashed: string[] = [];
    const controller = new AbortController();
    const app = deleteApp(files, folders, trashed, (entry) => {
      if (entry.path === "Full/C.md") controller.abort();
    });
    const tool = createDeleteTool(app, () => false);
    await expect(tool.execute("d", { path: "Full", recursive: true }, controller.signal)).rejects.toThrow(/abort/i);
    expect(trashed).toEqual(["Full/A.md", "Full/B.md", "Full/C.md"]);
    expect(folders.has("Full")).toBe(true);
  });

  it("Stop inside a nested folder ends the whole delete", async () => {
    const { files, folders, folder } = folderWithFiles();
    const inner = new TFolder();
    inner.path = "Full/Inner";
    inner.name = "Inner";
    inner.parent = folder;
    inner.children = [];
    folder.children.unshift(inner);
    folders.set("Full/Inner", inner);
    for (const name of ["X.md", "Y.md"]) {
      const file = new TFile();
      file.path = `Full/Inner/${name}`;
      file.name = name;
      file.parent = inner;
      inner.children.push(file);
      files.set(file.path, file);
    }
    const trashed: string[] = [];
    const controller = new AbortController();
    const app = deleteApp(files, folders, trashed, (entry) => {
      if (entry.path === "Full/Inner/X.md") controller.abort();
    });
    const tool = createDeleteTool(app, () => false);
    await expect(tool.execute("d", { path: "Full", recursive: true }, controller.signal)).rejects.toThrow(/abort/i);
    expect(trashed).toEqual(["Full/Inner/X.md"]);
    expect(files.has("Full/A.md")).toBe(true);
  });

  it("Stop while the folder tree is checked stops a single-file delete", async () => {
    const { files, folders } = folderWithFiles();
    const controller = new AbortController();
    const trashed: string[] = [];
    const adapter = {
      stat: async () => {
        controller.abort(); // Stop lands during the check, before anything was removed.
        return { type: "file" };
      },
    };
    const tool = createDeleteTool(deleteApp(files, folders, trashed, undefined, adapter), () => false);
    await expect(tool.execute("d", { path: "Full/A.md" }, controller.signal)).rejects.toThrow(/abort/i);
    expect(trashed).toEqual([]);
  });

  it("Stop while the rename's parent folder is made stops the rename", async () => {
    const file = new TFile();
    file.path = "Note.md";
    file.name = "Note.md";
    const renamed: string[] = [];
    const controller = new AbortController();
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === "Note.md" ? file : null),
        getFileByPath: (path: string) => (path === "Note.md" ? file : null),
        getFolderByPath: () => null,
        getAllLoadedFiles: () => [file],
        getFiles: () => [file],
        getConfig: () => false,
        setConfig: () => undefined,
        createFolder: async () => {
          controller.abort();
        },
        adapter: { exists: async () => false, mkdir: async () => controller.abort(), list: async () => { throw new Error("no such folder"); } },
      },
      fileManager: { renameFile: async (_f: TFile, newPath: string) => void renamed.push(newPath) },
    } as unknown as App;
    const tool = createRenameTool(app, () => false);
    await expect(tool.execute("r", { path: "Note.md", newPath: "Sub/Moved.md" }, controller.signal)).rejects.toThrow(/abort/i);
    expect(renamed).toEqual([]);
  });

  it("a rename that is already aborted creates no folder", async () => {
    const file = new TFile();
    file.path = "Note.md";
    file.name = "Note.md";
    const created: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === "Note.md" ? file : null),
        getFileByPath: (path: string) => (path === "Note.md" ? file : null),
        getFolderByPath: () => null,
        getAllLoadedFiles: () => [file],
        getFiles: () => [file],
        getConfig: () => false,
        setConfig: () => undefined,
        createFolder: async (path: string) => void created.push(path),
        adapter: {
          exists: async () => false,
          list: async () => {
            throw new Error("no such folder");
          },
        },
      },
      fileManager: { renameFile: async () => undefined },
    } as unknown as App;
    const tool = createRenameTool(app, () => false);
    await expect(tool.execute("r", { path: "Note.md", newPath: "Sub/Moved.md" }, controller.signal)).rejects.toThrow(/abort/i);
    expect(created).toEqual([]);
  });
});
