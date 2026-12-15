import { describe, expect, it } from "vitest";
import { FakeAdapter } from "../../support/fake-adapter";

/** The fake keeps a file's bytes with the file: rename, trash and remove move or drop them, and stat counts bytes. */
describe("FakeAdapter binary files", () => {
  it("a text write and remove drop the bytes", async () => {
    const adapter = new FakeAdapter();
    adapter.seedBinary("a.bin", new Uint8Array([0, 255]));
    await adapter.write("a.bin", "text");
    expect([...new Uint8Array(await adapter.readBinary("a.bin"))]).toEqual([116, 101, 120, 116]);
    adapter.seedBinary("b.bin", new Uint8Array([0, 255]));
    await adapter.remove("b.bin");
    await expect(adapter.readBinary("b.bin")).rejects.toThrow(/ENOENT/);
  });

  it("stat counts bytes, not the text view", async () => {
    const adapter = new FakeAdapter();
    adapter.seedBinary("a.bin", new Uint8Array([0, 255, 254]));
    expect((await adapter.stat("a.bin"))?.size).toBe(3);
  });

  it("a folder implied only by a file under it exists, has a stat and can be renamed", async () => {
    const adapter = new FakeAdapter();
    adapter.files.set("x/y/z.md", "z"); // a test that fills the map directly
    expect(await adapter.exists("x/y")).toBe(true);
    expect((await adapter.stat("x"))?.type).toBe("folder");
    await adapter.rename("x/y", "x/w");
    expect(await adapter.read("x/w/z.md")).toBe("z");
  });

  it("trashLocal makes .trash a real folder: listed at the root and renamable", async () => {
    const adapter = new FakeAdapter({ "f.md": "f" });
    await adapter.trashLocal("f.md");
    expect((await adapter.list("")).folders).toContain(".trash");
    expect((await adapter.stat(".trash"))?.type).toBe("folder");
    adapter.seed("g.md", "g");
    await adapter.mkdir("d");
    await adapter.trashLocal("d");
    expect((await adapter.list(".trash")).folders).toContain(".trash/d");
  });

  it("an append to a binary file keeps the bytes it has and adds the new ones", async () => {
    const adapter = new FakeAdapter();
    adapter.seedBinary("a.bin", new Uint8Array([0, 255]));
    await adapter.append("a.bin", "x");
    expect([...new Uint8Array(await adapter.readBinary("a.bin"))]).toEqual([0, 255, 120]);
    expect((await adapter.stat("a.bin"))?.size).toBe(3);
  });

  it("list shows a folder that only a file or a folder further down implies", async () => {
    const adapter = new FakeAdapter();
    adapter.files.set("a/b/c/f.md", "f");
    expect((await adapter.list("")).folders).toEqual(["a"]);
    expect((await adapter.list("a")).folders).toEqual(["a/b"]);
    expect((await adapter.list("a/b")).folders).toEqual(["a/b/c"]);
  });

  it("a folder is never renamed onto a file, even when files may be overwritten", async () => {
    const adapter = new FakeAdapter({ "dir/in.md": "i", "dest.md": "d" });
    adapter.renameOverwrites = true;
    await expect(adapter.rename("dir", "dest.md")).rejects.toThrow(/already exists/);
    expect(await adapter.read("dest.md")).toBe("d");
    expect(await adapter.exists("dir/in.md")).toBe(true);
  });

  it("a rename over a binary destination replaces its bytes and keeps the source time", async () => {
    const adapter = new FakeAdapter();
    adapter.renameOverwrites = true;
    adapter.seedBinary("dest.bin", new Uint8Array([9, 9]));
    adapter.seed("src.md", "hi");
    const before = (await adapter.stat("src.md"))?.mtime;
    await adapter.rename("src.md", "dest.bin");
    expect([...new Uint8Array(await adapter.readBinary("dest.bin"))]).toEqual([104, 105]);
    expect((await adapter.stat("dest.bin"))?.mtime).toBe(before);
    await adapter.mkdir("t");
    adapter.seed("t/old.md", "o");
    const oldTime = (await adapter.stat("t/old.md"))?.mtime;
    await adapter.rename("t", "u");
    expect((await adapter.stat("u/old.md"))?.mtime).toBe(oldTime);
  });

  it("an implied folder lists its files, and is a listed folder after a rename and after a trash", async () => {
    const adapter = new FakeAdapter();
    adapter.files.set("x/y/z.md", "z");
    expect((await adapter.list("x/y")).files).toEqual(["x/y/z.md"]);
    await adapter.rename("x/y", "x/w");
    expect((await adapter.list("x")).folders).toEqual(["x/w"]);
    adapter.files.set("i/j/k.md", "k");
    await adapter.trashLocal("i/j");
    expect((await adapter.list("")).folders).toContain(".trash");
    expect((await adapter.list(".trash")).folders).toEqual([".trash/j"]);
    await adapter.mkdir("empty");
    await adapter.trashLocal("empty");
    expect((await adapter.list(".trash")).folders).toContain(".trash/empty");
  });

  it("a rename keeps the time of the file it moves, not the clock of the rename", async () => {
    const adapter = new FakeAdapter();
    adapter.seed("a.md", "a");
    const before = (await adapter.stat("a.md"))?.mtime;
    adapter.seed("b.md", "b");
    adapter.seed("c.md", "c"); // the clock moves on
    await adapter.rename("a.md", "d.md");
    expect((await adapter.stat("d.md"))?.mtime).toBe(before);
  });

  it("a seeded file puts its folders in place: they exist, have a stat, and can be renamed", async () => {
    const adapter = new FakeAdapter({ "x/y/z.md": "z" });
    expect(await adapter.exists("x/y")).toBe(true);
    expect((await adapter.stat("x"))?.type).toBe("folder");
    await adapter.rename("x/y", "x/w");
    expect(await adapter.read("x/w/z.md")).toBe("z");
  });

  const bytes = new Uint8Array([0, 1, 255]);
  const read = async (adapter: FakeAdapter, path: string) => [...new Uint8Array(await adapter.readBinary(path))];

  it("rename and trashLocal move the bytes; remove and rmdir drop them", async () => {
    const adapter = new FakeAdapter();
    await adapter.mkdir("d");
    await adapter.writeBinary("d/b.bin", bytes.buffer);
    expect((await adapter.stat("d/b.bin"))?.size).toBe(3);
    await adapter.rename("d/b.bin", "d/c.bin");
    expect(await read(adapter, "d/c.bin")).toEqual([0, 1, 255]);
    await expect(adapter.readBinary("d/b.bin")).rejects.toThrow(/ENOENT/);
    await adapter.rename("d", "e");
    expect(await read(adapter, "e/c.bin")).toEqual([0, 1, 255]);
    await adapter.trashLocal("e/c.bin");
    expect(await read(adapter, ".trash/c.bin")).toEqual([0, 1, 255]);
    expect(await adapter.exists(".trash")).toBe(true);
    await expect(adapter.readBinary("e/c.bin")).rejects.toThrow(/ENOENT/);
    await adapter.rmdir(".trash", true);
    await expect(adapter.readBinary(".trash/c.bin")).rejects.toThrow(/ENOENT/);
  });

  it("a text write over bytes drops them, and seed replaces them", async () => {
    const adapter = new FakeAdapter();
    adapter.seedBinary("a.bin", bytes);
    await adapter.append("a.bin", "x");
    expect(await adapter.read("a.bin")).toContain("x");
    adapter.seedBinary("b.bin", bytes);
    adapter.seed("b.bin", "hello");
    expect(await read(adapter, "b.bin")).toEqual([104, 101, 108, 108, 111]);
  });
});
