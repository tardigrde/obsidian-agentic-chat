import { describe, expect, it } from "vitest";
import { FakeVault } from "../../helpers/fake-vault";

describe("FakeVault adapter.writeBinary", () => {
  it("overwrites an existing file and needs the folder, like Obsidian", async () => {
    const vault = new FakeVault();
    await vault.adapter.mkdir("d");
    await vault.adapter.writeBinary("d/b.md", new TextEncoder().encode("one").buffer);
    await vault.adapter.writeBinary("d/b.md", new TextEncoder().encode("two").buffer);
    expect(await vault.adapter.read("d/b.md")).toBe("two");
    // The same rules as write: a dot-folder file stays off the index; a disk-only file is overwritten, not indexed.
    await vault.adapter.mkdir(".hidden");
    await vault.adapter.writeBinary(".hidden/b.bin", new TextEncoder().encode("h").buffer);
    expect(await vault.adapter.read(".hidden/b.bin")).toBe("h");
    expect(vault.getAbstractFileByPath(".hidden/b.bin")).toBeNull();
    await expect(vault.adapter.writeBinary("nope/b.md", new Uint8Array([1]).buffer)).rejects.toThrow(/ENOENT/);
  });

  it("keeps the bytes with the file: createBinary, rename, and a delete that is followed by a new file", async () => {
    const vault = new FakeVault();
    await vault.adapter.mkdir("d");
    const raw = new Uint8Array([0, 255, 120]);
    await vault.createBinary("d/a.bin", raw.buffer);
    const bytes = async (path: string) => [...new Uint8Array(await vault.adapter.readBinary(path))];
    expect(await bytes("d/a.bin")).toEqual([0, 255, 120]);
    await vault.adapter.rename("d/a.bin", "d/b.bin");
    expect(await bytes("d/b.bin")).toEqual([0, 255, 120]);
    await vault.adapter.rmdir("d/b.bin", false);
    await vault.adapter.write("d/b.bin", new TextDecoder().decode(raw)); // the same text, new file
    expect(await bytes("d/b.bin")).toEqual([...new TextEncoder().encode(new TextDecoder().decode(raw))]);
  });

  it("a text write after writeBinary wins over the kept bytes, and the caller's buffer is not shared", async () => {
    const vault = new FakeVault();
    const buffer = new Uint8Array([0, 255]).buffer;
    await vault.adapter.writeBinary("a.bin", buffer);
    new Uint8Array(buffer)[0] = 9; // the caller reuses its buffer
    const read = async () => [...new Uint8Array(await vault.adapter.readBinary("a.bin"))];
    expect(await read()).toEqual([0, 255]);
    const view = new Uint8Array(await vault.adapter.readBinary("a.bin"));
    view[0] = 7; // the reader changes what it got
    expect(await read()).toEqual([0, 255]);
    await vault.adapter.write("a.bin", "text");
    expect(await read()).toEqual([116, 101, 120, 116]);
  });
});
