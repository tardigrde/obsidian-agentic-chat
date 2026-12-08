import { describe, expect, it } from "vitest";
import { crashAtEveryStep, runOnceAndTwice } from "../../support/crash-points";
import type { FakeAdapter } from "../../support/fake-adapter";

/**
 * The "run twice, crash halfway" lens (docs/development/lenses.md): the helper
 * must catch a seeded bug and refuse a test that cannot crash. The real write
 * paths: storage-crash.test.ts and session-manager-crash.test.ts.
 */


/** The seeded bug: replace a file by deleting it first. A crash between the two steps loses it. */
async function replaceByDelete(adapter: FakeAdapter, path: string, content: string): Promise<void> {
  await adapter.remove(path);
  await adapter.write(path, content);
}

describe("crashAtEveryStep", () => {
  it("catches a write that loses the file when it crashes halfway", async () => {
    const scenario = {
      files: { "note.md": "old" },
      write: (adapter: FakeAdapter) => replaceByDelete(adapter, "note.md", "new"),
      check: async (adapter: FakeAdapter) => {
        expect(["old", "new"]).toContain(await adapter.read("note.md"));
      },
    };
    await expect(crashAtEveryStep(scenario)).rejects.toThrow(/after a crash at file operation 2 of 2: Not found: note.md/);
  });

  it("catches a write whose last step destroys the file", async () => {
    const scenario = {
      files: { "note.md": "old" },
      write: async (adapter: FakeAdapter) => {
        await adapter.write("note.md", "new");
        await adapter.remove("note.md"); // seeded bug: the finished write loses the file
      },
      check: async (adapter: FakeAdapter) => {
        expect(["old", "new"]).toContain(await adapter.read("note.md").catch(() => "(lost)"));
      },
    };
    await expect(crashAtEveryStep(scenario)).rejects.toThrow(/after the write finished \(2 file operations\)/);
  });

  it("catches a write that never replaces the file, when the check asserts the finished state", async () => {
    const scenario = {
      files: { "note.md": "old" },
      write: async (adapter: FakeAdapter) => {
        await adapter.write("note.md.tmp", "new"); // seeded bug: the rename never happens
      },
      check: async (adapter: FakeAdapter, _step: number, finished: boolean) => {
        expect(finished ? ["new"] : ["old", "new"]).toContain(await adapter.read("note.md"));
      },
    };
    await expect(crashAtEveryStep(scenario)).rejects.toThrow(/after the write finished/);
  });

  it("refuses a write that does not run the same steps each time", async () => {
    let runs = 0;
    const scenario = {
      write: async (adapter: FakeAdapter) => {
        runs += 1;
        await adapter.write("a.md", "1");
        if (runs === 1) await adapter.write("b.md", "2"); // only the counting run takes 2 steps
      },
      check: async () => {},
    };
    await expect(crashAtEveryStep(scenario)).rejects.toThrow(/does not run the same steps each time/);
  });

  it("refuses a write that does no file operation", async () => {
    await expect(crashAtEveryStep({ write: async () => {}, check: async () => {} })).rejects.toThrow(/nothing to crash/);
  });
});

describe("runOnceAndTwice", () => {
  it("shows an append that is not safe to repeat", async () => {
    const { once, twice } = await runOnceAndTwice({ "log.md": "" }, (adapter) => adapter.append("log.md", "line\n"));
    expect(twice).not.toEqual(once);
  });

  it("refuses a write that does nothing, which would look safe to repeat", async () => {
    await expect(runOnceAndTwice({ "a.md": "x" }, async () => {})).rejects.toThrow(/nothing to compare/);
  });
});
