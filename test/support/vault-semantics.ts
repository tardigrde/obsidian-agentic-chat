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
    name: "adapter.write into a missing folder fails; after mkdir a dot-folder file is on disk but not in the index",
    run: async (vault, _parseYaml, dir) => {
      const folder = `.${dir}`;
      const path = `${folder}/hidden.md`;
      let writeWithoutFolder = "wrote";
      try {
        await vault.adapter.write(path, "h");
      } catch {
        writeWithoutFolder = "threw";
      }
      await vault.adapter.mkdir(folder);
      await vault.adapter.write(path, "h");
      return { writeWithoutFolder, indexed: vault.getAbstractFileByPath(path) !== null, exists: await vault.adapter.exists(path), read: await vault.adapter.read(path) };
    },
    expected: { writeWithoutFolder: "threw", indexed: false, exists: true, read: "h" },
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
