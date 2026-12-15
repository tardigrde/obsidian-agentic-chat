/**
 * One table of vault behaviors, run in two hosts: in vitest against `FakeVault`
 * and the `obsidian` mock (test/unit/vault-tools/vault-semantics.test.ts), and in real Obsidian
 * against `app.vault` (test/e2e/specs/vault-semantics.e2e.ts). Where the hosts
 * differ, fix the fake, not the table: a fake that behaves differently from
 * Obsidian lets a bug pass every unit test.
 *
 * Each `run` is sent to the real app as source text, so it must be
 * self-contained: no imports, no outer variables, no named inner functions.
 * It gets the vault, Obsidian's `parseYaml`, and a folder name of its own.
 * `expected` is written by hand from what real Obsidian does.
 */

/** The part of Obsidian's Vault the table uses; `app.vault` and `FakeVault` both fit. */
export interface SemanticsFile {
  stat: { size: number; mtime: number };
}
export interface SemanticsVault {
  create(path: string, content: string): Promise<SemanticsFile>;
  createFolder(path: string): Promise<unknown>;
  modify(file: SemanticsFile, content: string): Promise<void>;
  process(file: SemanticsFile, transform: (content: string) => string): Promise<string>;
  cachedRead(file: SemanticsFile): Promise<string>;
  trash(file: SemanticsFile, system: boolean): Promise<void>;
  getAbstractFileByPath(path: string): unknown;
  adapter: {
    write(path: string, content: string): Promise<void>;
    read(path: string): Promise<string>;
    exists(path: string): Promise<boolean>;
    mkdir(path: string): Promise<void>;
    append(path: string, content: string): Promise<void>;
    remove(path: string): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    list(path: string): Promise<{ files: string[]; folders: string[] }>;
    stat(path: string): Promise<{ type: string; mtime: number; size: number } | null>;
  };
}

export type SemanticsRun = (vault: SemanticsVault, parseYaml: (text: string) => unknown, dir: string) => Promise<unknown>;

export interface SemanticsCase {
  name: string;
  run: SemanticsRun;
  expected: unknown;
  /** Adapter methods the case calls beyond read, write, exists, mkdir and list; a fake without them does not run it. */
  needs?: string[];
}

export const VAULT_SEMANTICS: SemanticsCase[] = [
  {
    name: "adapter: remove, read and rename of a missing path",
    needs: ["remove", "rename"],
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(dir);
      // A TypeError means the method is missing, not that it refused.
      const outcome = async (action: () => Promise<unknown>) => {
        try {
          await action();
          return "ok";
        } catch (error) {
          return error instanceof TypeError ? "missing method" : "threw";
        }
      };
      return {
        remove: await outcome(() => vault.adapter.remove(`${dir}/missing.md`)),
        read: await outcome(() => vault.adapter.read(`${dir}/missing.md`)),
        rename: await outcome(() => vault.adapter.rename(`${dir}/missing.md`, `${dir}/other.md`)),
      };
    },
    expected: { remove: "threw", read: "threw", rename: "threw" },
  },
  {
    name: "adapter: append to a missing file, rename onto an existing file",
    needs: ["append", "rename"],
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(dir);
      let append = "ok";
      try {
        await vault.adapter.append(`${dir}/new.md`, "x");
      } catch {
        append = "threw";
      }
      await vault.adapter.write(`${dir}/a.md`, "A");
      await vault.adapter.write(`${dir}/b.md`, "B");
      let rename = "ok";
      try {
        await vault.adapter.rename(`${dir}/a.md`, `${dir}/b.md`);
      } catch {
        rename = "threw";
      }
      return {
        append,
        appended: (await vault.adapter.exists(`${dir}/new.md`)) ? await vault.adapter.read(`${dir}/new.md`) : null,
        rename,
        a: (await vault.adapter.exists(`${dir}/a.md`)) ? await vault.adapter.read(`${dir}/a.md`) : null,
        b: await vault.adapter.read(`${dir}/b.md`),
      };
    },
    expected: { append: "ok", appended: "x", rename: "threw", a: "A", b: "B" },
  },
  {
    name: "adapter: list gives direct children only, as full paths",
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(`${dir}/sub/deep`);
      await vault.adapter.write(`${dir}/top.md`, "t");
      await vault.adapter.write(`${dir}/sub/inner.md`, "i");
      await vault.adapter.write(`${dir}/sub/deep/d.md`, "d");
      const listed = await vault.adapter.list(dir);
      const relative = (paths: string[]) => paths.map((entry) => entry.slice(dir.length + 1)).sort();
      return { files: relative(listed.files), folders: relative(listed.folders), nestedMkdir: await vault.adapter.exists(`${dir}/sub/deep`) };
    },
    expected: { files: ["top.md"], folders: ["sub"], nestedMkdir: true },
  },
  {
    // src/tools/vault/read-tools.ts:176 treats a throwing list as "not a folder", so a throw for a file or a missing path matters.
    name: "adapter: list of a missing path and of a file throws; a trailing slash is accepted",
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(`${dir}/sub`);
      await vault.adapter.write(`${dir}/f.md`, "x");
      const outcome = async (path: string) => {
        try {
          await vault.adapter.list(path);
          return "ok";
        } catch {
          return "threw";
        }
      };
      const slashed = await vault.adapter.list(`${dir}/`);
      const relative = (paths: string[]) => paths.map((p) => p.slice(dir.length + 1)).sort();
      return {
        missing: await outcome(`${dir}/nope`),
        onFile: await outcome(`${dir}/f.md`),
        trailingSlash: { files: relative(slashed.files), folders: relative(slashed.folders) },
      };
    },
    expected: { missing: "threw", onFile: "threw", trailingSlash: { files: ["f.md"], folders: ["sub"] } },
  },
  {
    name: "adapter: mkdir of an existing folder; stat is stable and changes after a write",
    needs: ["stat"],
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(dir);
      let mkdirAgain = "ok";
      try {
        await vault.adapter.mkdir(dir);
      } catch {
        mkdirAgain = "threw";
      }
      await vault.adapter.write(`${dir}/s.md`, "ab");
      const first = await vault.adapter.stat(`${dir}/s.md`);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const second = await vault.adapter.stat(`${dir}/s.md`);
      await vault.adapter.write(`${dir}/s.md`, "éé");
      const third = await vault.adapter.stat(`${dir}/s.md`);
      return {
        mkdirAgain,
        type: first?.type,
        stable: first?.mtime === second?.mtime,
        newerAfterWrite: (third?.mtime ?? 0) > (first?.mtime ?? 0),
        size: third?.size,
        missing: await vault.adapter.stat(`${dir}/none.md`),
      };
    },
    expected: { mkdirAgain: "ok", type: "file", stable: true, newerAfterWrite: true, size: 4, missing: null },
  },
  {
    name: "create on an existing path fails and keeps the first content",
    run: async (vault, _parseYaml, dir) => {
      await vault.createFolder(dir);
      await vault.create(`${dir}/a.md`, "first");
      let threw = false;
      try {
        await vault.create(`${dir}/a.md`, "second");
      } catch {
        threw = true;
      }
      return { threw, kept: await vault.cachedRead(vault.getAbstractFileByPath(`${dir}/a.md`) as SemanticsFile) };
    },
    expected: { threw: true, kept: "first" },
  },
  {
    name: "modify updates stat.size and stat.mtime; cachedRead returns the new text",
    run: async (vault, _parseYaml, dir) => {
      await vault.createFolder(dir);
      const file = await vault.create(`${dir}/s.md`, "ab");
      const before = { size: file.stat.size, mtime: file.stat.mtime };
      await new Promise((resolve) => setTimeout(resolve, 20));
      await vault.modify(file, "abcd");
      return { sizeBefore: before.size, sizeAfter: file.stat.size, newer: file.stat.mtime > before.mtime, read: await vault.cachedRead(file) };
    },
    expected: { sizeBefore: 2, sizeAfter: 4, newer: true, read: "abcd" },
  },
  {
    name: "process with a throwing transform leaves the file unchanged and rethrows",
    run: async (vault, _parseYaml, dir) => {
      await vault.createFolder(dir);
      const file = await vault.create(`${dir}/p.md`, "keep");
      let message = "";
      try {
        await vault.process(file, () => {
          throw new Error("boom");
        });
      } catch (error) {
        message = (error as Error).message;
      }
      return { message, content: await vault.cachedRead(file) };
    },
    expected: { message: "boom", content: "keep" },
  },
  {
    name: "trash to the vault trash moves the file to .trash and out of the index",
    run: async (vault, _parseYaml, dir) => {
      await vault.createFolder(dir);
      const name = `${dir}-t.md`;
      const file = await vault.create(`${dir}/${name}`, "bye");
      await vault.trash(file, false);
      return { indexed: vault.getAbstractFileByPath(`${dir}/${name}`) !== null, inTrash: await vault.adapter.exists(`.trash/${name}`) };
    },
    expected: { indexed: false, inTrash: true },
  },
  {
    // src/session/session-manager.ts and src/agent/action-audit-log.ts make their folder first, because a write does not.
    name: "adapter: write into a missing folder fails, and works after mkdir",
    run: async (vault, _parseYaml, dir) => {
      const path = `${dir}/sub/a.md`;
      let withoutFolder = "wrote";
      try {
        await vault.adapter.write(path, "h");
      } catch {
        withoutFolder = "threw";
      }
      await vault.adapter.mkdir(`${dir}/sub`);
      await vault.adapter.write(path, "h");
      return { withoutFolder, exists: await vault.adapter.exists(path), read: await vault.adapter.read(path) };
    },
    expected: { withoutFolder: "threw", exists: true, read: "h" },
  },
  {
    name: "a file in a dot-folder is on disk but not in the vault index",
    run: async (vault, _parseYaml, dir) => {
      const folder = `.${dir}`;
      const path = `${folder}/hidden.md`;
      await vault.adapter.mkdir(folder);
      await vault.adapter.write(path, "h");
      return { indexed: vault.getAbstractFileByPath(path) !== null, exists: await vault.adapter.exists(path), read: await vault.adapter.read(path) };
    },
    expected: { indexed: false, exists: true, read: "h" },
  },
  {
    // src/session/session-manager.ts and src/agent/action-audit-log.ts append to files under a folder they create first.
    name: "adapter: append into a missing parent folder",
    needs: ["append"],
    run: async (vault, _parseYaml, dir) => {
      // A TypeError means the method is missing, not that it refused.
      const outcome = async (action: () => Promise<unknown>) => {
        try {
          await action();
          return "ok";
        } catch (error) {
          return error instanceof TypeError ? "missing method" : "threw";
        }
      };
      return {
        append: await outcome(() => vault.adapter.append(`${dir}/nope/a.md`, "x")),
        parentCreated: await vault.adapter.exists(`${dir}/nope`),
      };
    },
    expected: { append: "threw", parentCreated: false },
  },
  {
    // src/tools/vault/adapter-trash.ts:71,171 call adapter.rmdir(path, recursive).
    name: "adapter: rmdir of a missing path, a file, a non-empty folder, and an empty folder",
    needs: ["rmdir"],
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(`${dir}/full`);
      await vault.adapter.write(`${dir}/full/in.md`, "i");
      await vault.adapter.mkdir(`${dir}/empty`);
      await vault.adapter.write(`${dir}/f.md`, "f");
      // A TypeError means the method is missing, not that it refused.
      const outcome = async (action: () => Promise<unknown>) => {
        try {
          await action();
          return "ok";
        } catch (error) {
          return error instanceof TypeError ? "missing method" : "threw";
        }
      };
      const adapter = vault.adapter as unknown as { rmdir(path: string, recursive: boolean): Promise<void> };
      const result = {
        missing: await outcome(() => adapter.rmdir(`${dir}/none`, false)),
        onFile: await outcome(() => adapter.rmdir(`${dir}/f.md`, false)),
        fileGone: !(await vault.adapter.exists(`${dir}/f.md`)),
        nonEmptyNotRecursive: await outcome(() => adapter.rmdir(`${dir}/full`, false)),
        fullStillThere: await vault.adapter.exists(`${dir}/full/in.md`),
        empty: await outcome(() => adapter.rmdir(`${dir}/empty`, false)),
        emptyGone: !(await vault.adapter.exists(`${dir}/empty`)),
        nonEmptyRecursive: await outcome(() => adapter.rmdir(`${dir}/full`, true)),
        fullGone: !(await vault.adapter.exists(`${dir}/full`)),
      };
      return result;
    },
    expected: { missing: "threw", onFile: "ok", fileGone: true, nonEmptyNotRecursive: "threw", fullStillThere: true, empty: "threw", emptyGone: false, nonEmptyRecursive: "ok", fullGone: true },
  },
  {
    // src/tools/vault/adapter-trash.ts:66,149,166 call adapter.trashLocal for an unindexed file or folder.
    name: "adapter: trashLocal of a file, a folder, and a missing path",
    needs: ["trashLocal"],
    run: async (vault, _parseYaml, dir) => {
      const unique = `t-${dir.split("/").pop()}`; // the trash is shared, so the names must not repeat
      await vault.adapter.mkdir(`${dir}/${unique}`);
      await vault.adapter.write(`${dir}/${unique}/in.md`, "i");
      await vault.adapter.write(`${dir}/${unique}.md`, "f");
      // A TypeError means the method is missing, not that it refused.
      const outcome = async (action: () => Promise<unknown>) => {
        try {
          await action();
          return "ok";
        } catch (error) {
          return error instanceof TypeError ? "missing method" : "threw";
        }
      };
      const adapter = vault.adapter as unknown as { trashLocal(path: string): Promise<void> };
      return {
        file: await outcome(() => adapter.trashLocal(`${dir}/${unique}.md`)),
        fileGone: !(await vault.adapter.exists(`${dir}/${unique}.md`)),
        folder: await outcome(() => adapter.trashLocal(`${dir}/${unique}`)),
        folderGone: !(await vault.adapter.exists(`${dir}/${unique}`)),
        folderInTrash: await vault.adapter.exists(`.trash/${unique}/in.md`),
        inTrash: await vault.adapter.exists(`.trash/${unique}.md`),
        missing: await outcome(() => adapter.trashLocal(`${dir}/none.md`)),
      };
    },
    expected: { file: "ok", fileGone: true, folder: "ok", folderGone: true, folderInTrash: true, inTrash: true, missing: "threw" },
  },
  {
    // src/session/session-manager.ts renames a temp file over a session; src/tools/vault/write-tools.ts renames notes.
    name: "adapter: rename success, to a missing parent, onto a folder, and a folder onto a folder",
    needs: ["rename"],
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(`${dir}/a`);
      await vault.adapter.mkdir(`${dir}/b`);
      await vault.adapter.write(`${dir}/a/in.md`, "i");
      await vault.adapter.write(`${dir}/f.md`, "f");
      // A TypeError means the method is missing, not that it refused.
      const outcome = async (action: () => Promise<unknown>) => {
        try {
          await action();
          return "ok";
        } catch (error) {
          return error instanceof TypeError ? "missing method" : "threw";
        }
      };
      return {
        ok: await outcome(() => vault.adapter.rename(`${dir}/f.md`, `${dir}/g.md`)),
        moved: [await vault.adapter.exists(`${dir}/f.md`), await vault.adapter.exists(`${dir}/g.md`)],
        missingSource: await outcome(() => vault.adapter.rename(`${dir}/none.md`, `${dir}/x.md`)),
        missingParent: await outcome(() => vault.adapter.rename(`${dir}/g.md`, `${dir}/nope/g.md`)),
        ontoFolder: await outcome(() => vault.adapter.rename(`${dir}/g.md`, `${dir}/b`)),
        gStillThere: await vault.adapter.exists(`${dir}/g.md`),
        folderOntoFolder: await outcome(() => vault.adapter.rename(`${dir}/a`, `${dir}/b`)),
        folderOntoFile: await outcome(() => vault.adapter.rename(`${dir}/b`, `${dir}/g.md`)),
        folderMoved: [await vault.adapter.exists(`${dir}/a`), await vault.adapter.exists(`${dir}/b/in.md`)],
      };
    },
    expected: { ok: "ok", moved: [false, true], missingSource: "threw", missingParent: "threw", ontoFolder: "threw", gStillThere: true, folderOntoFolder: "threw", folderOntoFile: "threw", folderMoved: [true, false] },
  },
  {
    // src/session/session-manager.ts and src/retrieval stat a file or folder before reading it.
    name: "adapter: stat of a folder, and size in bytes after an append",
    needs: ["stat", "append"],
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(dir);
      await vault.adapter.write(`${dir}/s.md`, "ab");
      await vault.adapter.append(`${dir}/s.md`, "é");
      const folder = await vault.adapter.stat(dir);
      const file = await vault.adapter.stat(`${dir}/s.md`);
      return { folderType: folder?.type, fileType: file?.type, size: file?.size };
    },
    expected: { folderType: "folder", fileType: "file", size: 4 },
  },
  {
    // src/plugins/plugin-vault.ts:146 writes binary files; src/agent/undo.ts:79 and src/tools/document-tools.ts:115 read them.
    name: "adapter: writeBinary and readBinary round-trip bytes; a missing parent and a missing file throw",
    needs: ["writeBinary", "readBinary"],
    run: async (vault, _parseYaml, dir) => {
      await vault.adapter.mkdir(dir);
      const adapter = vault.adapter as unknown as {
        writeBinary(path: string, data: ArrayBuffer): Promise<void>;
        readBinary(path: string): Promise<ArrayBuffer>;
      };
      // A TypeError means the method is missing, not that it refused.
      const outcome = async (action: () => Promise<unknown>) => {
        try {
          await action();
          return "ok";
        } catch (error) {
          return error instanceof TypeError ? "missing method" : "threw";
        }
      };
      await adapter.writeBinary(`${dir}/b.bin`, new Uint8Array([0, 1, 255]).buffer);
      return {
        bytes: [...new Uint8Array(await adapter.readBinary(`${dir}/b.bin`))],
        missingParent: await outcome(() => adapter.writeBinary(`${dir}/nope/b.bin`, new Uint8Array([1]).buffer)),
        missingFile: await outcome(() => adapter.readBinary(`${dir}/none.bin`)),
      };
    },
    expected: { bytes: [0, 1, 255], missingParent: "threw", missingFile: "threw" },
  },
  {
    name: "parseYaml reads nested maps, lists, numbers, quoted strings, and block text",
    run: async (_vault, parseYaml) =>
      parseYaml("map:\n  inner: 1\nlist:\n  - x\n  - y\nnum: 3\nquoted: '3'\nflag: true\nblock: |\n  l1\n  l2\n"),
    expected: { map: { inner: 1 }, list: ["x", "y"], num: 3, quoted: "3", flag: true, block: "l1\nl2\n" },
  },
  {
    name: "parseYaml rejects tab indentation and an unclosed flow list",
    run: async (_vault, parseYaml) => {
      const threw: boolean[] = [];
      for (const text of ["a:\n\tb: 1", "a: [1, 2"]) {
        try {
          parseYaml(text);
          threw.push(false);
        } catch {
          threw.push(true);
        }
      }
      return threw;
    },
    expected: [true, true],
  },
];
