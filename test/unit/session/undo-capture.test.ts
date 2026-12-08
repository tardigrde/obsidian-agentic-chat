import { describe, expect, it } from "vitest";
import { TFile, type App } from "obsidian";
import { captureUndo } from "../../../src/agent/undo";

function fileAt(path: string): TFile {
  return Object.assign(new (TFile as unknown as new () => TFile)(), { path });
}

describe("undo capture", () => {
  const appWithBytes = (bytes: Uint8Array) =>
    ({
      vault: {
        getAbstractFileByPath: () => fileAt("a.md"),
        cachedRead: () => Promise.resolve(new TextDecoder().decode(bytes)),
        adapter: { readBinary: () => Promise.resolve(bytes.slice().buffer) },
      },
    }) as unknown as App;

  it("captures no inverse for a binary file, so it cannot restore a corrupt one", async () => {
    const png = appWithBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await expect(captureUndo(png, "delete", { path: "a.md" })).resolves.toBeNull();
  });

  it("keeps undo for a text note that holds a replacement character", async () => {
    const note = appWithBytes(new TextEncoder().encode("bad � import"));
    await expect(captureUndo(note, "edit", { path: "a.md" })).resolves.toMatchObject({ kind: "content" });
  });
});
