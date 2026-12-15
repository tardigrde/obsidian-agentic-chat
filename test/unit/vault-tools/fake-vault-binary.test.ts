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

  it("trash moves the bytes to .trash or drops them; a text write with the same text replaces them", async () => {
    const vault = new FakeVault();
    const raw = new Uint8Array([0, 255, 120]);
    const text = new TextDecoder().decode(raw);
    const encoded = [...new TextEncoder().encode(text)];
    const bytes = async (path: string) => [...new Uint8Array(await vault.adapter.readBinary(path))];
    const made = await vault.createBinary("a.bin", raw.buffer);
    await vault.trash(made, false);
    expect(await bytes(".trash/a.bin")).toEqual([0, 255, 120]);
    await vault.adapter.write("a.bin", text);
    expect(await bytes("a.bin")).toEqual(encoded); // a new file, not the deleted one
    await vault.adapter.writeBinary("b.bin", raw.buffer);
    await vault.adapter.write("b.bin", text); // the same text, written as text
    expect(await bytes("b.bin")).toEqual(encoded);
    await vault.adapter.writeBinary("c.bin", raw.buffer);
    await vault.modify(vault.getAbstractFileByPath("c.bin") as never, text);
    expect(await bytes("c.bin")).toEqual(encoded);
  });

  it("createBinary copies the buffer, and a folder rename or delete carries every file under it", async () => {
    const vault = new FakeVault();
    const buffer = new Uint8Array([0, 255]).buffer;
    await vault.createBinary("keep.bin", buffer);
    new Uint8Array(buffer)[0] = 9; // the caller reuses its buffer
    const bytes = async (path: string) => [...new Uint8Array(await vault.adapter.readBinary(path))];
    expect(await bytes("keep.bin")).toEqual([0, 255]);
    await vault.adapter.mkdir("dir");
    await vault.adapter.mkdir("dir/sub");
    await vault.adapter.writeBinary("dir/sub/a.bin", new Uint8Array([0, 255, 1]).buffer);
    await vault.adapter.rename("dir", "moved");
    expect(await bytes("moved/sub/a.bin")).toEqual([0, 255, 1]);
    await vault.adapter.rmdir("moved", true);
    await vault.adapter.mkdir("moved");
    await vault.adapter.mkdir("moved/sub");
    await vault.create("moved/sub/a.bin", new TextDecoder().decode(new Uint8Array([0, 255, 1]))); // a new file at the old path
    expect(await bytes("moved/sub/a.bin")).toEqual([...new TextEncoder().encode(new TextDecoder().decode(new Uint8Array([0, 255, 1])))]);
  });

  it("process and append replace the bytes, a throwing process keeps them, and trash drops them from the old path", async () => {
    const vault = new FakeVault();
    const raw = new Uint8Array([0, 255, 120]);
    const text = new TextDecoder().decode(raw);
    const encoded = [...new TextEncoder().encode(text)];
    const bytes = async (path: string) => [...new Uint8Array(await vault.adapter.readBinary(path))];
    const file = async (path: string) => await vault.createBinary(path, raw.buffer);
    const a = await file("a.bin");
    await expect(vault.process(a, () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await bytes("a.bin")).toEqual([0, 255, 120]);
    await vault.process(a, (current) => current); // the same text, written by process
    expect(await bytes("a.bin")).toEqual(encoded);
    const b = await file("b.bin");
    await vault.append(b, ""); // an empty append is still a text write
    expect(await bytes("b.bin")).toEqual(encoded);
    const c = await file("c.bin");
    await vault.trash(c, true);
    await vault.create("c.bin", text); // a new file at the old path
    expect(await bytes("c.bin")).toEqual(encoded);
  });
});
