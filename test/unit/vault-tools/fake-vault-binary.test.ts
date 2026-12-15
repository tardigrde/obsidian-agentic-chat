import { describe, expect, it } from "vitest";
import { FakeVault } from "../../helpers/fake-vault";

describe("FakeVault adapter.writeBinary", () => {
  it("overwrites an existing file and needs the folder, like Obsidian", async () => {
    const vault = new FakeVault();
    await vault.adapter.mkdir("d");
    await vault.adapter.writeBinary("d/b.md", new TextEncoder().encode("one").buffer);
    await vault.adapter.writeBinary("d/b.md", new TextEncoder().encode("two").buffer);
    expect(await vault.adapter.read("d/b.md")).toBe("two");
    await expect(vault.adapter.writeBinary("nope/b.md", new Uint8Array([1]).buffer)).rejects.toThrow(/ENOENT/);
  });
});
