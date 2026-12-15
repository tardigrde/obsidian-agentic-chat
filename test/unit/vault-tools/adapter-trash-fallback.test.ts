import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { trashAdapterFolder, trashVaultEntry } from "../../../src/tools/vault/adapter-trash";
import { FakeVault } from "../../helpers/fake-vault";

/**
 * The fallback of a folder delete when the trash refuses. FakeVault.adapter.rmdir now behaves
 * like real Obsidian (test/support/vault-semantics.ts): rmdir(path, false) throws for any folder,
 * even an empty one. The product passes recursive=false for a plain folder delete.
 */
describe("trashAdapterFolder fallback", () => {
  // Owner decision 2026-12-15 (factory v4 batch 1): a bug a row shows is recorded, not fixed here. Finding F4-1 in NEXT.md.
  it.fails("F4-1: an empty folder is removed by rmdir when trashSystem and trashLocal fail", async () => {
    const vault = new FakeVault();
    await vault.createFolder("empty");
    const adapter = vault.adapter as unknown as Record<string, unknown>;
    adapter.trashSystem = async () => false;
    adapter.trashLocal = async () => {
      throw new Error("no trash");
    };
    const app = { vault } as unknown as App;
    await expect(trashAdapterFolder(app, "empty", false)).resolves.toBe("removed");
    expect(await vault.adapter.exists("empty")).toBe(false);
  });

  // The same last fallback in trashVaultEntry (src/tools/vault/adapter-trash.ts:71): the trash call leaves the folder on disk.
  it.fails("F4-1: trashVaultEntry removes an empty folder by rmdir when the trash leaves it and trashLocal fails", async () => {
    const vault = new FakeVault();
    await vault.createFolder("empty");
    const adapter = vault.adapter as unknown as Record<string, unknown>;
    adapter.trashLocal = async () => {
      throw new Error("no trash");
    };
    const app = { vault, fileManager: { trashFile: async () => undefined } } as unknown as App;
    await expect(trashVaultEntry(app, vault.getAbstractFileByPath("empty") as never)).resolves.toBe("removed");
    expect(await vault.adapter.exists("empty")).toBe(false);
  });
});
