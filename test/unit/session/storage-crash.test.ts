import type { DataAdapter } from "obsidian";
import { describe, expect, it } from "vitest";
import { writeFileAtomically } from "../../../src/vault/storage";
import { crashAtEveryStep, runOnceAndTwice } from "../../support/crash-points";
import type { FakeAdapter } from "../../support/fake-adapter";

/** The crash lens on writeFileAtomically, with its production fallback (renameOver's default). */

const data = (adapter: FakeAdapter) => adapter.asDataAdapter() as DataAdapter;

describe("writeFileAtomically under the crash lens", () => {
  it("leaves the old or the new file at every crash point when rename overwrites", async () => {
    const { steps } = await crashAtEveryStep({
      files: { "folder/note.md": "old" },
      folders: ["folder"],
      options: { renameOverwrites: true },
      write: (adapter) => writeFileAtomically(data(adapter), "folder/note.md", "new"),
      check: async (adapter, _step, finished) => {
        expect(finished ? ["new"] : ["old", "new"]).toContain(await adapter.read("folder/note.md"));
        if (finished) expect(await adapter.exists("folder/note.md.tmp")).toBe(false);
      },
    });
    expect(steps).toBe(2); // write the temp file, rename it over the target
  });

  for (const renameOverwrites of [true, false]) {
    it(`leaves the same files when it runs twice (rename overwrites: ${renameOverwrites})`, async () => {
      const write = (adapter: FakeAdapter) => writeFileAtomically(data(adapter), "note.md", "new");
      const { once, twice } = await runOnceAndTwice({ "note.md": "old" }, write, { renameOverwrites });
      expect(twice).toEqual(once);
      expect(once).toEqual({ "note.md": "new" });
    });
  }

  it("keeps the new bytes in the temp file when a crash hits the remove-then-rename fallback", async () => {
    // Known gap (BRAIN-44 follow-up): on an adapter that refuses to rename over
    // a file, renameOver's default removes the target, then renames. A crash
    // between the two leaves the new bytes only in <file>.tmp. Nothing is
    // lost, but a reader that does not look there (tool-artifact metadata)
    // misses them. This test pins the gap so a fix shows up as a change here.
    const outcomes = new Set<string>();
    const { steps } = await crashAtEveryStep({
      files: { "folder/note.md": "old" },
      folders: ["folder"],
      options: { renameOverwrites: false },
      write: (adapter) => writeFileAtomically(data(adapter), "folder/note.md", "new"),
      check: async (adapter, _step, finished) => {
        const content = await adapter.read("folder/note.md").catch(() => null);
        if (finished) {
          expect(content).toBe("new");
          expect(await adapter.exists("folder/note.md.tmp")).toBe(false);
          return;
        }
        if (content === null) {
          expect(await adapter.read("folder/note.md.tmp")).toBe("new");
          outcomes.add("only-in-temp");
        } else {
          expect(["old", "new"]).toContain(content);
        }
      },
    });
    expect(steps).toBe(4); // write temp, refused rename, remove target, rename
    expect(outcomes).toEqual(new Set(["only-in-temp"]));
  });
});
