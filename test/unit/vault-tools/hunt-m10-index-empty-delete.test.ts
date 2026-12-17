import { describe, expect, it } from "vitest";
import { TFolder, type App } from "obsidian";
import { createVaultTools } from "../../../src/tools/vault-tools";
import { ReadMemo } from "../../../src/vault/read-memo";

describe("hunt M10: index-empty folder with disk-only contents", () => {
  it("A05-M10: delete precheck refuses a folder the index calls empty but disk shows non-empty", async () => {
    const folder = new TFolder();
    folder.path = "Notes";
    folder.name = "Notes";
    folder.children = [];
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === "Notes" ? folder : null),
        getFileByPath: () => null,
        getFiles: () => [],
        getAllLoadedFiles: () => [folder],
        adapter: {
          exists: async (path: string) => path === "Notes" || path === "Notes/.hidden",
          stat: async (path: string) => (path === "Notes" ? { type: "folder" } : { type: "file" }),
          list: async () => ({ folders: [], files: ["Notes/.hidden"] }),
        },
      },
    } as unknown as App;

    const del = createVaultTools(app, () => false, new ReadMemo()).find((tool) => tool.name === "delete");
    const precheck = (del as unknown as { precheck?: (args: unknown) => Promise<string | null> })?.precheck;

    const reason = await precheck?.({ path: "Notes" });
    expect(reason ?? "").toMatch(/Folder not empty.*recursive:true/);
  });

  function makeApp(listing: { folders: string[]; files: string[] }): App {
    const folder = new TFolder();
    folder.path = "Notes";
    folder.name = "Notes";
    folder.children = [];
    return {
      vault: {
        getAbstractFileByPath: (path: string) => (path === "Notes" ? folder : null),
        getFileByPath: () => null,
        getFiles: () => [],
        getAllLoadedFiles: () => [folder],
        adapter: {
          exists: async (path: string) => path === "Notes",
          stat: async () => ({ type: "folder" }),
          list: async () => listing,
        },
      },
    } as unknown as App;
  }

  const precheckOf = (app: App) => {
    const del = createVaultTools(app, () => false, new ReadMemo()).find((tool) => tool.name === "delete");
    return (del as unknown as { precheck?: (args: unknown) => Promise<string | null> })?.precheck;
  };

  it("A05-M10: recursive:true is not refused for the same folder", async () => {
    const reason = await precheckOf(makeApp({ folders: [], files: ["Notes/.hidden"] }))?.({ path: "Notes", recursive: true });
    expect(reason).toBeNull();
  });

  it("A05-M10: an index-empty folder that is also empty on disk is not refused", async () => {
    const reason = await precheckOf(makeApp({ folders: [], files: [] }))?.({ path: "Notes" });
    expect(reason).toBeNull();
  });

  it("A05-M10: a plain delete refuses the same folder at execute time too", async () => {
    const app = makeApp({ folders: [], files: ["Notes/.hidden"] });
    const del = createVaultTools(app, () => false, new ReadMemo()).find((tool) => tool.name === "delete");
    await expect(del!.execute("call-1", { path: "Notes" } as never)).rejects.toThrow(/Folder not empty/);
  });

  it("A05-M10: a Stop during the disk inspection still stops the delete", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const folder = new TFolder();
    folder.path = "Notes";
    folder.name = "Notes";
    folder.children = [];
    let statCalls = 0;
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === "Notes" ? folder : null),
        getFileByPath: () => null,
        getFiles: () => [],
        getAllLoadedFiles: () => [folder],
        adapter: {
          exists: async () => true,
          // The first stat is the delete guard's tree check; the second is the empty-folder inspection.
          stat: async () => {
            statCalls += 1;
            if (statCalls >= 2) await gate;
            return { type: "folder" };
          },
          list: async () => ({ folders: [], files: ["Notes/.hidden"] }),
        },
      },
      fileManager: { trashFile: async () => undefined },
    } as unknown as App;
    const del = createVaultTools(app, () => false, new ReadMemo()).find((tool) => tool.name === "delete");
    const controller = new AbortController();
    const pending = del!.execute("call-1", { path: "Notes" } as never, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    release();
    await expect(pending).rejects.toThrow(/abort/i);
  });

  it("A05-M10: an inspection error is not swallowed just because the path contains 'not found'", async () => {
    const folder = new TFolder();
    folder.path = "Not Found";
    folder.name = "Not Found";
    folder.children = [];
    const trashed: string[] = [];
    let listCalls = 0;
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === "Not Found" ? folder : null),
        getFileByPath: () => null,
        getFiles: () => [],
        getAllLoadedFiles: () => [folder],
        adapter: {
          exists: async () => true,
          stat: async () => ({ type: "folder" }),
          list: async () => {
            listCalls += 1;
            // The tree guard lists once cleanly; the delete-time inspection fails.
            if (listCalls === 1) return { folders: [], files: [] };
            throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          },
        },
      },
      fileManager: {
        trashFile: async (entry: { path: string }) => {
          trashed.push(entry.path);
          throw new Error("must not delete");
        },
      },
    } as unknown as App;
    const del = createVaultTools(app, () => false, new ReadMemo()).find((tool) => tool.name === "delete");
    await expect(del!.execute("call-1", { path: "Not Found" } as never)).rejects.toThrow(/unable to inspect/i);
    expect(trashed).toEqual([]);
  });

  it("A05-M10: the disk guard checks the indexed spelling, not the model's NFD spelling", async () => {
    // The index (and the disk) hold the NFC spelling; the model supplies NFD.
    // The guard must ask the disk under the indexed spelling — under the model's
    // spelling the folder "does not exist" and the precheck would allow the delete.
    const indexed = "Notes/Caf\u00e9";
    const model = indexed.normalize("NFD");
    expect(model).not.toBe(indexed);
    const folder = new TFolder();
    folder.path = indexed;
    folder.name = indexed.split("/").pop() ?? "";
    folder.children = [];
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === indexed ? folder : null),
        getFileByPath: () => null,
        getFiles: () => [],
        getAllLoadedFiles: () => [folder],
        adapter: {
          exists: async (path: string) => path === indexed || path === `${indexed}/.hidden`,
          stat: async () => ({ type: "folder" }),
          list: async () => ({ folders: [], files: [`${indexed}/.hidden`] }),
        },
      },
    } as unknown as App;
    const del = createVaultTools(app, () => false, new ReadMemo()).find((tool) => tool.name === "delete");
    const precheck = (del as unknown as { precheck?: (args: unknown) => Promise<string | null> })?.precheck;
    const reason = await precheck?.({ path: model });
    expect(reason ?? "").toMatch(/Folder not empty.*recursive:true/);
  });
});
