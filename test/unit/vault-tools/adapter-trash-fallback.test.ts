import { describe, expect, it } from "vitest";
import { TFile, type App } from "obsidian";
import { trashAdapterFolder, trashTreeFolderRecursive, trashVaultEntry } from "../../../src/tools/vault/adapter-trash";
import { FakeVault } from "../../helpers/fake-vault";

/**
 * The fallback of a folder delete when the trash refuses. FakeVault.adapter.rmdir now behaves
 * like real Obsidian (test/support/vault-semantics.ts): rmdir(path, false) throws for any folder,
 * even an empty one. The product passes recursive=false for a plain folder delete. Without a
 * trash that delete stops with a clear message and deletes nothing: a recursive removal would
 * also take a file that arrived after the emptiness check (PR #745 review).
 */
describe("trashAdapterFolder fallback", () => {
  it("F4-1: a plain delete of an empty folder without a trash says so and keeps the folder (no raw EISDIR)", async () => {
    const vault = new FakeVault();
    await vault.createFolder("empty");
    const adapter = vault.adapter as unknown as Record<string, unknown>;
    adapter.trashSystem = async () => false;
    adapter.trashLocal = async () => {
      throw new Error("no trash");
    };
    const app = { vault } as unknown as App;
    await expect(trashAdapterFolder(app, "empty", false)).rejects.toThrow("empty could not be moved to the trash, so nothing was deleted.");
    expect(await vault.adapter.exists("empty")).toBe(true);
  });

  // A file that arrived after the caller's check must survive a plain delete (PR #745 review: TRASH_RACE).
  it("F4-1: a plain folder delete keeps a file that arrived after the caller's check", async () => {
    const vault = new FakeVault();
    await vault.createFolder("late");
    await vault.create("late/new.md", "arrived after the check");
    const adapter = vault.adapter as unknown as Record<string, unknown>;
    adapter.trashSystem = async () => false;
    adapter.trashLocal = async () => {
      throw new Error("no trash");
    };
    const app = { vault } as unknown as App;
    await expect(trashAdapterFolder(app, "late", false)).rejects.toThrow("nothing was deleted");
    expect(await vault.adapter.exists("late/new.md")).toBe(true);
  });

  it("F4-1: a plain folder delete keeps a file that arrives during the delete itself", async () => {
    const vault = new FakeVault();
    await vault.createFolder("race");
    const adapter = vault.adapter as unknown as Record<string, unknown>;
    adapter.trashSystem = async () => false;
    // The file arrives after any emptiness check, just as the folder is removed.
    const rmdir = (adapter.rmdir as (path: string, recursive: boolean) => Promise<void>).bind(vault.adapter);
    adapter.rmdir = async (path: string, recursive: boolean) => {
      if (path === "race") await vault.create("race/late.md", "arrived during the delete");
      await rmdir(path, recursive);
    };
    adapter.trashLocal = async () => {
      throw new Error("no trash");
    };
    const app = { vault } as unknown as App;
    await expect(trashAdapterFolder(app, "race", false)).rejects.toThrow("nothing was deleted");
    expect(await vault.adapter.exists("race")).toBe(true);
  });

  it("names the entries already moved to trash when a recursive delete fails part way", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Tree");
    await vault.create("Tree/a.md", "a");
    await vault.create("Tree/b.md", "b");
    await vault.create("Tree/c.md", "c");
    let calls = 0;
    const app = {
      vault,
      fileManager: {
        trashFile: async (entry: TFile) => {
          calls += 1;
          if (calls === 3) throw new Error("disk gone");
          await vault.trash(entry);
        },
      },
    } as unknown as App;

    await expect(trashTreeFolderRecursive(app, vault.getAbstractFileByPath("Tree") as never)).rejects.toThrow(
      /disk gone.*Already moved to trash: Tree\/a\.md, Tree\/b\.md/s,
    );
  });

  // The same last fallback in trashVaultEntry (src/tools/vault/adapter-trash.ts:71): the trash call leaves the folder on disk.
  it("F4-1: trashVaultEntry keeps the folder and says so when the trash leaves it and trashLocal fails", async () => {
    const vault = new FakeVault();
    await vault.createFolder("empty");
    const adapter = vault.adapter as unknown as Record<string, unknown>;
    adapter.trashLocal = async () => {
      throw new Error("no trash");
    };
    const app = { vault, fileManager: { trashFile: async () => undefined } } as unknown as App;
    await expect(trashVaultEntry(app, vault.getAbstractFileByPath("empty") as never)).rejects.toThrow("nothing was deleted");
    expect(await vault.adapter.exists("empty")).toBe(true);
  });
});
