import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { TFile, TFolder } from "obsidian";
import { applyUndo, captureUndo } from "../../../src/agent/undo";
import { sha256Hex } from "../../../src/utils/sha256";
import { FakeApp } from "../../helpers/fake-vault";

/** Tiny in-memory vault backing the undo capture/apply round-trips. */
function makeApp(initial: Record<string, string> = {}, initialFolders: string[] = []) {
  const files = new Map<string, string>(Object.entries(initial));
  const folders = new Set<string>(initialFolders);
  const fileFor = (path: string): TFile | null => {
    if (!files.has(path)) return null;
    const file = new TFile();
    file.path = path;
    return file;
  };
  const folderFor = (path: string): TFolder | null => {
    if (!folders.has(path)) return null;
    const folder = new TFolder();
    folder.path = path;
    folder.children = [];
    return folder;
  };
  const app = {
    vault: {
      getAbstractFileByPath: (p: string) => fileFor(p) ?? folderFor(p),
      cachedRead: async (f: TFile) => files.get(f.path) ?? "",
      read: async (f: TFile) => files.get(f.path) ?? "",
      modify: async (f: TFile, c: string) => void files.set(f.path, c),
      process: async (f: TFile, fn: (content: string) => string) => {
        const content = fn(files.get(f.path) ?? "");
        files.set(f.path, content);
        return content;
      },
      trash: async (f: TFile) => void files.delete(f.path),
      create: async (p: string, c: string) => {
        files.set(p, c);
        const file = new TFile();
        file.path = p;
        return file;
      },
      createFolder: async (p: string) => void folders.add(p),
      getFolderByPath: (p: string) => (folders.has(p) ? { path: p } : null),
      getConfig: () => false,
      setConfig: () => undefined,
    },
    fileManager: {
      renameFile: async (f: TFile, np: string) => {
        const c = files.get(f.path) ?? "";
        files.delete(f.path);
        files.set(np, c);
      },
      trashFile: async (f: TFile) => void files.delete(f.path),
    },
  } as unknown as App;
  return { app, files, folders };
}

describe("captureUndo + applyUndo", () => {
  it("reverts a write over an existing file", async () => {
    const { app, files } = makeApp({ "n.md": "old" });
    const entry = await captureUndo(app, "write", { path: "n.md", content: "new" });
    expect(entry).toMatchObject({ kind: "content", path: "n.md", before: "old" });
    expect(entry?.kind === "content" && entry.beforeSummary?.length).toBe("old".length);
    files.set("n.md", "new");
    await applyUndo(app, entry!);
    expect(files.get("n.md")).toBe("old");
  });

  it("reverts a write that created a new file by removing it", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "hi" });
    expect(entry).toEqual({ kind: "content", path: "n.md", before: null, after: { kind: "body", sha256: sha256Hex("hi"), length: 2 } });
    files.set("n.md", "hi");
    await applyUndo(app, entry!);
    expect(files.has("n.md")).toBe(false);
  });

  it("removes a created file and says so when the system trash leaves it in place", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "hi" });
    files.set("n.md", "hi");
    // Obsidian's system trash can return without moving anything (a Linux
    // desktop with no trash service), and this vault has no .trash folder.
    const calls: string[] = [];
    const target = app as unknown as {
      fileManager: { trashFile: (file: TFile) => Promise<void> };
      vault: { adapter: unknown };
    };
    target.fileManager.trashFile = async () => void calls.push("trashFile");
    target.vault.adapter = {
      exists: async (path: string) => files.has(path),
      trashLocal: async () => {
        calls.push("trashLocal");
        throw new Error("no .trash");
      },
      remove: async (path: string) => {
        calls.push("remove");
        files.delete(path);
      },
    };

    const message = await applyUndo(app, entry!);

    expect(calls).toEqual(["trashFile", "trashLocal", "remove"]);
    expect(files.has("n.md")).toBe(false);
    expect(message).toBe("Removed n.md (it didn't exist before, bypassed trash).");
  });

  it("captures edit only when the file exists", async () => {
    const { app } = makeApp({ "n.md": "x" });
    expect(await captureUndo(app, "edit", { path: "n.md", edits: [] })).toMatchObject({ kind: "content", before: "x" });
    const { app: empty } = makeApp();
    expect(await captureUndo(empty, "edit", { path: "n.md", edits: [] })).toBeNull();
  });

  it("restores a deleted file", async () => {
    const { app, files } = makeApp({ "n.md": "body" });
    const entry = await captureUndo(app, "delete", { path: "n.md" });
    expect(entry).toMatchObject({ kind: "delete", path: "n.md", before: "body" });
    expect(entry?.kind === "delete" && entry.beforeSummary?.length).toBe("body".length);
    files.delete("n.md");
    await applyUndo(app, entry!);
    expect(files.get("n.md")).toBe("body");
  });

  it("restores a deleted empty folder", async () => {
    const { app, folders } = makeApp({}, ["Empty"]);
    const entry = await captureUndo(app, "delete", { path: "Empty" });
    expect(entry).toEqual({ kind: "delete_folder", path: "Empty" });
    folders.delete("Empty");
    await applyUndo(app, entry!);
    expect(folders.has("Empty")).toBe(true);
  });

  it("reverses a rename", async () => {
    const { app, files } = makeApp({ "a.md": "body" });
    const entry = await captureUndo(app, "rename", { path: "a.md", newPath: "b.md" });
    expect(entry).toEqual({ kind: "rename", from: "a.md", to: "b.md" });
    await app.fileManager.renameFile(Object.assign(new TFile(), { path: "a.md" }), "b.md"); // simulate rename
    await applyUndo(app, entry!);
    expect(files.has("a.md")).toBe(true);
    expect(files.has("b.md")).toBe(false);
  });

  it("undoes a rename whose destination folder is indexed under another spelling", async () => {
    const indexedFolder = "Café".normalize("NFC");
    const requestedFolder = indexedFolder.normalize("NFD");
    const { app, files } = makeApp({ [`${indexedFolder}/b.md`]: "body" });
    const folder = Object.assign(new TFolder(), { path: indexedFolder, children: [] });
    const file = Object.assign(new TFile(), { path: `${indexedFolder}/b.md` });
    (app.vault as unknown as { getAllLoadedFiles: () => unknown[] }).getAllLoadedFiles = () => [folder, file];

    await applyUndo(app, { kind: "rename", from: "a.md", to: `${requestedFolder}/b.md` });

    expect(files.has("a.md")).toBe(true);
    expect(files.has(`${indexedFolder}/b.md`)).toBe(false);
  });

  it("undoes a file created under an NFD spelling that the vault indexed as NFC", async () => {
    const nfc = "Café.md".normalize("NFC");
    const { app, files } = makeApp({ [nfc]: "new" });
    const indexed = app.vault.getAbstractFileByPath(nfc);
    (app.vault as unknown as { getAllLoadedFiles: () => unknown[] }).getAllLoadedFiles = () => [indexed];
    await applyUndo(app, { kind: "content", path: nfc.normalize("NFD"), before: null });
    expect(files.has(nfc)).toBe(false);
  });

  it("undoes a case-only rename on a case-insensitive disk", async () => {
    const { app, files } = makeApp({ "A.md": "body" });
    (app.vault as unknown as { adapter: unknown }).adapter = {
      exists: async (p: string) => [...files.keys()].some((k) => k.toLowerCase() === p.toLowerCase()),
    };
    await applyUndo(app, { kind: "rename", from: "a.md", to: "A.md" });
    expect(files.get("a.md")).toBe("body");
  });

  it("rename undo refuses to clobber a new file at the original path", async () => {
    const { app, files } = makeApp({ "b.md": "renamed-body", "a.md": "occupant-body" });
    await expect(applyUndo(app, { kind: "rename", from: "a.md", to: "b.md" })).rejects.toThrow(/already exists/);
    expect(files.get("a.md")).toBe("occupant-body");
    expect(files.get("b.md")).toBe("renamed-body");
  });

  it("finds an NFC file named with the NFD spelling", async () => {
    const fake = new FakeApp();
    const nfc = "Café.md".normalize("NFC");
    await fake.vault.create(nfc, "original-body");
    const entry = await captureUndo(fake as unknown as App, "edit", {
      path: nfc.normalize("NFD"),
      edits: [{ oldText: "original", newText: "x" }],
    });
    // The after body is the applied edit ("x-body"), not the body before it.
    expect(entry).toMatchObject({ kind: "content", before: "original-body", after: { kind: "body", sha256: sha256Hex("x-body"), length: 6 } });
  });

  it("never throws on capture failure", async () => {
    const broken = { vault: {} } as unknown as App;
    expect(await captureUndo(broken, "write", { path: "n.md", content: "x" })).toBeNull();
  });

  it("refuses a created file edited while it is moved aside for removal", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent" });
    files.set("n.md", "agent");
    const fileManager = app.fileManager as unknown as {
      renameFile: (file: TFile, newPath: string) => Promise<void>;
    };
    const original = fileManager.renameFile;
    fileManager.renameFile = async (file, newPath) => {
      await original(file, newPath);
      if (newPath !== "n.md") files.set(newPath, "user edit races the move");
    };

    await expect(applyUndo(app, entry!)).rejects.toThrow(/changed after the agent's change/);
    expect(files.get("n.md")).toBe("user edit races the move");
    expect([...files.keys()]).toEqual(["n.md"]);
  });

  it("undoes a large body unchanged and refuses when it changed after the agent", async () => {
    const { app, files } = makeApp();
    const big = "x".repeat(600_000);
    const entry = await captureUndo(app, "write", { path: "big.md", content: big });
    expect(entry).toMatchObject({ kind: "content", after: { kind: "body", length: big.length } });
    files.set("big.md", big);
    expect(await applyUndo(app, entry!)).toContain("Removed big.md");
    expect(files.has("big.md")).toBe(false);

    const second = await captureUndo(app, "write", { path: "big.md", content: big });
    files.set("big.md", `${big}!`);
    await expect(applyUndo(app, second!)).rejects.toThrow(/changed after the agent's change/);
    expect(files.get("big.md")).toBe(`${big}!`);
  });

  it("refuses a same-length user edit after the agent", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent" });
    files.set("n.md", "other");
    await expect(applyUndo(app, entry!)).rejects.toThrow(/changed after the agent's change/);
    expect(files.get("n.md")).toBe("other");
  });

  it("refuses an uncheckable created file before moving it aside", async () => {
    const { app, files } = makeApp({ "n.md": "mine" });
    const moves: string[] = [];
    const fm = app.fileManager as unknown as { renameFile: (f: TFile, p: string) => Promise<void> };
    const original = fm.renameFile;
    fm.renameFile = async (f, p) => {
      moves.push(p);
      return original(f, p);
    };
    const entry = { kind: "content" as const, path: "n.md", before: null, after: { kind: "unknown" as const } };
    await expect(applyUndo(app, entry)).rejects.toThrow(/could not be checked/);
    expect(moves).toEqual([]);
    expect(files.has("n.md.undo-0")).toBe(false);
    expect([...files.keys()]).toEqual(["n.md"]);
    expect(files.get("n.md")).toBe("mine");
  });

  it("refuses an edit that lands between the undo read and the atomic process", async () => {
    const { app, files } = makeApp({ "n.md": "old" });
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent" });
    files.set("n.md", "agent");
    const vault = app.vault as unknown as {
      process: (file: TFile, fn: (content: string) => string) => Promise<string>;
    };
    const originalProcess = vault.process;
    vault.process = async (file, fn) => {
      files.set(file.path, "raced edit");
      return originalProcess(file, fn);
    };
    await expect(applyUndo(app, entry!)).rejects.toThrow(/changed after the agent's change/);
    expect(files.get("n.md")).toBe("raced edit");
  });

  it("moves a created file back when the move call fails after renaming", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent" });
    files.set("n.md", "agent");
    const renameFile = app.fileManager.renameFile;
    app.fileManager.renameFile = async (file: TFile, newPath: string) => {
      await renameFile(file, newPath);
      throw new Error("rename failed after moving");
    };
    await expect(applyUndo(app, entry!)).rejects.toThrow(/^rename failed after moving$/);
    expect(files.get("n.md")).toBe("agent");
    expect([...files.keys()]).toEqual(["n.md"]);
  });

  it("keeps the sync-size cap when WebCrypto is unavailable", async () => {
    const { app } = makeApp();
    const original = Object.getOwnPropertyDescriptor(window, "crypto");
    Object.defineProperty(window, "crypto", { configurable: true, value: {} });
    try {
      const big = "x".repeat(600_000);
      const entry = await captureUndo(app, "write", { path: "big.md", content: big });
      expect(entry).toMatchObject({ kind: "content", after: { kind: "unknown" } });
      expect(await captureUndo(app, "write", { path: "small.md", content: "ok" })).toMatchObject({
        kind: "content",
        after: { kind: "body", length: 2 },
      });
    } finally {
      if (original) Object.defineProperty(window, "crypto", original);
    }
  });

  it("reports an occupied original path instead of an impossible move back", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent" });
    files.set("n.md", "agent");
    const renameFile = app.fileManager.renameFile;
    let calls = 0;
    app.fileManager.renameFile = async (file: TFile, newPath: string) => {
      calls += 1;
      if (calls === 1) {
        await renameFile(file, newPath);
        files.set("n.md", "someone else");
        throw new Error("rename failed after moving");
      }
      throw new Error("must not try to overwrite the occupant");
    };
    await expect(applyUndo(app, entry!)).rejects.toThrow(/^rename failed after moving The file remains at n\.md\.undo-0; n\.md is occupied/);
    expect(calls).toBe(1);
    expect(files.get("n.md")).toBe("someone else");
    expect(files.has("n.md.undo-0")).toBe(true);
  });

  it("keeps an edit made during the undo digest instead of trashing it", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent" });
    files.set("n.md", "agent");
    const originalCrypto = Object.getOwnPropertyDescriptor(window, "crypto");
    const digest = Uint8Array.from((sha256Hex("agent").match(/../g) ?? []).map((hex) => Number.parseInt(hex, 16)));
    Object.defineProperty(window, "crypto", {
      configurable: true,
      value: {
        subtle: {
          digest: async () => {
            files.set("n.md.undo-0", "user edit during hash");
            return digest.buffer;
          },
        },
      },
    });
    try {
      await expect(applyUndo(app, entry!)).rejects.toThrow(/changed after the agent's change/);
      expect(files.get("n.md")).toBe("user edit during hash");
      expect(files.has("n.md.undo-0")).toBe(false);
    } finally {
      if (originalCrypto) Object.defineProperty(window, "crypto", originalCrypto);
    }
  });

  it("reports a move failure on the production vault.rename path", async () => {
    const fake = new FakeApp();
    const entry = await captureUndo(fake as unknown as App, "write", { path: "n.md", content: "agent" });
    const file = await fake.vault.create("n.md", "agent");
    const originalRename = fake.vault.rename.bind(fake.vault);
    let calls = 0;
    fake.vault.rename = async (target: TFile, newPath: string) => {
      calls += 1;
      await originalRename(target, newPath);
      if (calls === 1) throw new Error("vault rename failed after moving");
    };
    await expect(applyUndo(fake as unknown as App, entry!)).rejects.toThrow(/^vault rename failed after moving$/);
    expect(calls).toBe(2);
    expect(fake.vault.getAbstractFileByPath("n.md")?.path).toBe("n.md");
    expect(fake.vault.getAbstractFileByPath("n.md.undo-0")).toBeNull();
    expect(file.path).toBe("n.md");
  });

  it("names the temporary path when the file cannot be moved back", async () => {
    const { app, files } = makeApp();
    const entry = await captureUndo(app, "write", { path: "n.md", content: "agent" });
    files.set("n.md", "agent");
    const renameFile = app.fileManager.renameFile;
    let calls = 0;
    app.fileManager.renameFile = async (file: TFile, newPath: string) => {
      calls += 1;
      if (calls === 1) {
        await renameFile(file, newPath);
        throw new Error("rename failed after moving");
      }
      throw new Error("still locked");
    };
    await expect(applyUndo(app, entry!)).rejects.toThrow(/remains at n\.md\.undo-0; move it back to n\.md/);
    expect(files.has("n.md")).toBe(false);
    expect(files.has("n.md.undo-0")).toBe(true);
  });

});
