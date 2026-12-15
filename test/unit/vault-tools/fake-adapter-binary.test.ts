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
