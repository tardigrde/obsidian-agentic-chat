import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { createWriteTool } from "../../../src/tools/vault/write-tools";
import { FakeApp } from "../../helpers/fake-vault";

describe("M32 folder NFD variant on write", () => {
  it("puts a new note in the existing NFC folder when the path spells it NFD", async () => {
    const fake = new FakeApp();
    const nfcFolder = "Café".normalize("NFC");
    const nfdFolder = nfcFolder.normalize("NFD");
    expect(nfdFolder).not.toBe(nfcFolder);
    await fake.vault.create(`${nfcFolder}/existing.md`, "already here");

    const tool = createWriteTool(fake as unknown as App, () => false);
    await tool.execute("call-1", { path: `${nfdFolder}/new.md`, content: "fresh" });

    expect(fake.vault.hasFolder(nfdFolder)).toBe(false);
    expect(fake.vault.contentOf(`${nfcFolder}/new.md`)).toBe("fresh");
  });
});
