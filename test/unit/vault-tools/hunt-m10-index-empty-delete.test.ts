import { describe, expect, it } from "vitest";
import { TFolder, type App } from "obsidian";
import { createVaultTools } from "../../../src/tools/vault-tools";
import { ReadMemo } from "../../../src/vault/read-memo";

describe("hunt M10: index-empty folder with disk-only contents", () => {
  it.fails("A05-M10: delete precheck refuses a folder the index calls empty but disk shows non-empty", async () => {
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
});
