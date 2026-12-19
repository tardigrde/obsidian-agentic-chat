import { describe, expect, it } from "vitest";
import { TFolder, type App } from "obsidian";
import { assertDeletableTree, DeleteRefusedError, inspectDeleteScope } from "../../../src/vault/delete-guard";

/** A vault whose index holds `indexed` and whose disk holds `disk` (folder path → [files, folders]). */
function makeApp(options: {
  indexed?: { path: string; children: string[] };
  disk?: Record<string, { files: string[]; folders: string[] }>;
  listFails?: boolean;
}): App {
  const root = options.indexed;
  const folder = root ? Object.assign(new TFolder(), { path: root.path, name: root.path }) : null;
  if (folder && root) {
    folder.children = root.children.map((path) => Object.assign(new TFolder(), { path, name: path, children: [] }));
  }
  const disk = options.disk ?? {};
  return {
    vault: {
      getAbstractFileByPath: (path: string) => (folder && path === folder.path ? folder : null),
      adapter: {
        stat: async (path: string) => (disk[path] ? { type: "folder" } : null),
        list: async (path: string) => {
          if (options.listFails) throw new Error("EACCES");
          const entry = disk[path];
          if (!entry) throw new Error("ENOENT");
          return entry;
        },
      },
    },
  } as unknown as App;
}

const nothingIgnored = (): boolean => false;

describe("assertDeletableTree", () => {
  it("passes a folder with no private or protected content", async () => {
    const app = makeApp({ disk: { Notes: { files: ["Notes/a.md"], folders: ["Notes/sub"] }, "Notes/sub": { files: ["Notes/sub/b.md"], folders: [] } } });
    await expect(assertDeletableTree(app, "Notes", nothingIgnored)).resolves.toBeUndefined();
  });

  it("refuses an ignored entry in the index and does not name it", async () => {
    const app = makeApp({ indexed: { path: "Notes", children: ["Notes/secret"] } });
    const attempt = assertDeletableTree(app, "Notes", (path) => path.endsWith("secret"));
    await expect(attempt).rejects.toBeInstanceOf(DeleteRefusedError);
    await expect(attempt).rejects.toThrow(/holds private or protected content/);
    await expect(attempt).rejects.not.toThrow(/secret/);
  });

  it("refuses an ignored file that exists only on disk, in a nested folder (dot-files are not indexed)", async () => {
    const app = makeApp({
      disk: {
        Notes: { files: [], folders: ["Notes/.hidden/"] },
        "Notes/.hidden": { files: ["Notes/.hidden/token.md"], folders: [] },
      },
    });
    await expect(assertDeletableTree(app, "Notes", (path) => path.endsWith("token.md"))).rejects.toBeInstanceOf(DeleteRefusedError);
  });

  it("refuses a folder that holds the plugins folder", async () => {
    const app = makeApp({ disk: { Vault: { files: [], folders: ["Vault/Agentic Chat"] }, "Vault/Agentic Chat": { files: [], folders: [] } } });
    await expect(assertDeletableTree(app, "Vault", nothingIgnored, "Vault/Agentic Chat")).rejects.toBeInstanceOf(DeleteRefusedError);
  });

  it("fails closed with a plain error, not a refusal, when a folder cannot be listed", async () => {
    const app = makeApp({ disk: { Notes: { files: [], folders: [] } }, listFails: true });
    const attempt = assertDeletableTree(app, "Notes", nothingIgnored);
    await expect(attempt).rejects.toThrow(/unable to inspect it \(EACCES\)\. Nothing was deleted/);
    await expect(attempt).rejects.not.toBeInstanceOf(DeleteRefusedError);
  });
});

describe("inspectDeleteScope", () => {
  it("counts the union of index and disk children once, including hidden and nested disk files", async () => {
    const app = makeApp({
      indexed: { path: "Notes", children: ["Notes/a.md"] },
      disk: {
        Notes: { files: ["Notes/a.md", "Notes/.hidden.md"], folders: ["Notes/sub"] },
        "Notes/sub": { files: ["Notes/sub/b.md"], folders: [] },
      },
    });
    await expect(inspectDeleteScope(app, "Notes")).resolves.toEqual({ kind: "folder", itemCount: 4 });
  });

  it("fails closed when the disk listing fails", async () => {
    const app = makeApp({ disk: { Notes: { files: [], folders: [] } }, listFails: true });
    await expect(inspectDeleteScope(app, "Notes")).resolves.toEqual({ kind: "error", message: "EACCES" });
  });

  it("D6: fails closed on a stat-less adapter whose list throws, instead of calling the target a file", async () => {
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        adapter: {
          list: async () => {
            throw new Error("EACCES: cannot list");
          },
        },
      },
    } as unknown as App;
    await expect(inspectDeleteScope(app, "Notes")).resolves.toEqual({ kind: "error", message: "EACCES: cannot list" });
  });
});
