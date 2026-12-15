import { describe, expect, it } from "vitest";
import { CrashingAdapter, crashAtEveryStep } from "../../support/crash-points";

describe("CrashingAdapter defaults", () => {
  it("refuses to rename over an existing file, like desktop Obsidian, unless told otherwise", async () => {
    const files = new Map([["a.md", "a"], ["b.md", "b"]]);
    await expect(new CrashingAdapter(files, new Set(), 0).rename("a.md", "b.md")).rejects.toThrow(/already exists/);
    const overwriting = new CrashingAdapter(files, new Set(), 0, { renameOverwrites: true });
    await overwriting.rename("a.md", "b.md");
    expect(await overwriting.read("b.md")).toBe("a");
  });

  it("counts rmdir and writeBinary as file changes, so a crash can hit them", async () => {
    const adapter = new CrashingAdapter(new Map([["d/f.md", "f"]]), new Set(["d"]), 99);
    await adapter.writeBinary("d/b.bin", new Uint8Array([1]).buffer);
    await adapter.rmdir("d", true);
    expect(adapter.operations).toBe(2);
  });

  it("a nested file without a folder entry is in a real folder: exists, list, rename", async () => {
    const adapter = new CrashingAdapter(new Map([["d/f.md", "f"]]), new Set(), 99);
    expect(await adapter.exists("d")).toBe(true);
    expect((await adapter.list("")).folders).toEqual(["d"]);
    await adapter.rename("d", "e");
    expect((await adapter.list("")).folders).toEqual(["e"]);
  });

  it("crashAtEveryStep starts each run with the bytes that prepare wrote", async () => {
    const seen: number[][] = [];
    await crashAtEveryStep({
      folders: ["d"],
      prepare: async (adapter) => adapter.writeBinary("d/b.bin", new Uint8Array([0, 255]).buffer),
      write: async (adapter) => {
        seen.push([...new Uint8Array(await adapter.readBinary("d/b.bin"))]);
        await adapter.write("d/t.md", "t");
        await adapter.write("d/u.md", "u");
      },
      check: async () => undefined,
    });
    expect(seen.length).toBeGreaterThan(1);
    for (const bytes of seen) expect(bytes).toEqual([0, 255]);
  });

  it("keeps the bytes of a binary file across a restart", async () => {
    const adapter = new CrashingAdapter(new Map(), new Set(["d"]), 99);
    await adapter.writeBinary("d/b.bin", new Uint8Array([0, 255]).buffer);
    expect([...new Uint8Array(await adapter.restart().readBinary("d/b.bin"))]).toEqual([0, 255]);
  });
});
