import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { DataAdapter } from "obsidian";
import { describe, expect, it } from "vitest";
import { ObsidianSessionManager, SessionWriteRegistry } from "../src/session/session-manager";
import { writeFileAtomically } from "../src/vault/storage";
import { crashAtEveryStep, runOnceAndTwice } from "./support/crash-points";
import type { FakeAdapter } from "./support/fake-adapter";

/**
 * The "run twice, crash halfway" lens (docs/development/lenses.md): the helper
 * must catch a seeded bug, and the real write paths must survive it.
 */

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
const data = (adapter: FakeAdapter) => adapter.asDataAdapter() as DataAdapter;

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

  it("refuses a write that does no file operation", async () => {
    await expect(crashAtEveryStep({ write: async () => {}, check: async () => {} })).rejects.toThrow(/nothing to crash/);
  });
});

describe("runOnceAndTwice", () => {
  it("shows an append that is not safe to repeat", async () => {
    const { once, twice } = await runOnceAndTwice({ "log.md": "" }, (adapter) => adapter.append("log.md", "line\n"));
    expect(twice).not.toEqual(once);
  });
});

describe("write paths under the crash lens", () => {
  it("writeFileAtomically leaves the old or the new note at every crash point", async () => {
    for (const renameOverwrites of [true, false]) {
      const { steps } = await crashAtEveryStep({
        files: { "folder/note.md": "old" },
        folders: ["folder"],
        options: { renameOverwrites },
        write: (adapter) =>
          writeFileAtomically(data(adapter), "folder/note.md", "new", {
            replaceExisting: async () => {
              await adapter.remove("folder/note.md");
              await adapter.rename("folder/note.md.tmp", "folder/note.md");
            },
          }),
        check: async (adapter) => {
          const content = await adapter.read("folder/note.md").catch(() => "(lost)");
          // Known gap (BRAIN-44 follow-up): on an adapter that refuses to
          // rename over a file, the default fallback removes the target, then
          // renames. A crash between the two leaves the new bytes only in the
          // temp file. The bytes are not lost, but a reader that does not look
          // at the temp file (tool-artifact metadata) misses them.
          if (content === "(lost)") expect(await adapter.read("folder/note.md.tmp")).toBe("new");
          else expect(["old", "new"]).toContain(content);
        },
      });
      expect(steps).toBeGreaterThan(0);
    }
  });

  it("a session rewrite leaves the old or the new transcript at every crash point", async () => {
    for (const renameOverwrites of [true, false]) {
      let sessionPath = "";
      const { steps } = await crashAtEveryStep({
        options: { renameOverwrites },
        prepare: async (adapter) => {
          const sm = new ObsidianSessionManager(data(adapter), "sessions", "vault:test", new SessionWriteRegistry());
          sessionPath = (await sm.createSession(DEFAULTS)).path;
          for (const text of ["first", "second", "third"]) await sm.appendMessage(user(text));
        },
        write: async (adapter) => {
          const sm = new ObsidianSessionManager(data(adapter), "sessions", "vault:test", new SessionWriteRegistry());
          await sm.loadSession(sessionPath);
          await sm.rewriteMessages([user("first")]);
        },
        check: async (adapter) => {
          const sm = new ObsidianSessionManager(data(adapter), "sessions", "vault:test", new SessionWriteRegistry());
          await sm.loadSession(sessionPath);
          expect([1, 3]).toContain(sm.buildSessionContext().messages.length);
        },
      });
      expect(steps).toBeGreaterThan(1);
    }
  });
});
