import { afterEach, describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import { applyUndo, captureUndo, refreshUndoAfter, type UndoEntry } from "../../../src/agent/undo";

/**
 * The undo of a rename while something else changes the vault. The link rewrite of the real app is in
 * test/e2e/specs/undo-rename-links.e2e.ts; here `A.md` was renamed to `B.md` and `[[A]]` became `[[B]]`.
 */

interface Vault {
  app: App;
  files: Map<string, string>;
  onRead: (path: string) => void;
  onWrite: (path: string) => void;
}

function makeVault(initial: Record<string, string>): Vault {
  const files = new Map(Object.entries(initial));
  const fileFor = (path: string): TFile | null =>
    files.has(path) ? Object.assign(new TFile(), { path, name: path, basename: path.replace(/\.\w+$/, ""), extension: path.split(".").pop() ?? "" }) : null;
  const move = async (file: TFile, to: string): Promise<void> => {
    files.set(to, files.get(file.path) ?? "");
    files.delete(file.path);
  };
  const vault: Vault = {
    files,
    onRead: () => undefined,
    onWrite: () => undefined,
    app: {
      vault: {
        getConfig: () => true,
        setConfig: () => undefined,
        adapter: { exists: async (path: string) => files.has(path) },
        getAbstractFileByPath: fileFor,
        getFiles: () => [...files.keys()].map(fileFor),
        read: async (file: TFile) => {
          const text = files.get(file.path) ?? "";
          vault.onRead(file.path);
          return text;
        },
        process: async (file: TFile, change: (text: string) => string) => {
          vault.onWrite(file.path);
          files.set(file.path, change(files.get(file.path) ?? ""));
        },
        rename: move,
      },
      fileManager: { renameFile: move },
      metadataCache: {
        get resolvedLinks() {
          const target = files.has("B.md") ? "B.md" : "A.md";
          return Object.fromEntries([...files].filter(([, text]) => /\[\[[AB]\]\]/.test(text)).map(([path]) => [path, { [target]: 1 }]));
        },
      },
    } as unknown as App,
  };
  return vault;
}

/** The rename as the agent and Obsidian do it: the move, then the new link text. */
async function rename(vault: Vault): Promise<UndoEntry> {
  const entry = await captureUndo(vault.app, "rename", { path: "A.md", newPath: "B.md" });
  if (!entry) throw new Error("expected a rename to capture undo");
  vault.files.set("B.md", vault.files.get("A.md") ?? "");
  vault.files.delete("A.md");
  for (const [path, text] of vault.files) vault.files.set(path, text.replaceAll("[[A]]", "[[B]]"));
  await refreshUndoAfter(vault.app, entry);
  return entry;
}

describe("undo of a rename while the vault changes", () => {
  afterEach(() => vi.useRealTimers());

  it("does not overwrite a file that came to the old path while the notes were read", async () => {
    const vault = makeVault({ "A.md": "body", "N.md": "[[A]]" });
    const entry = await rename(vault);
    vault.onRead = (path) => void (path === "N.md" && vault.files.set("A.md", "someone else's note"));

    await expect(applyUndo(vault.app, entry)).rejects.toThrow("A.md already exists");
    expect(vault.files.get("A.md")).toBe("someone else's note");
  });

  it("keeps an edit that lands during the undo, and names the note", async () => {
    const vault = makeVault({ "A.md": "body", "N1.md": "[[A]] one", "N2.md": "[[A]] two" });
    const entry = await rename(vault);
    vault.files.set("N1.md", "[[B]] one, and mine");
    vault.onWrite = (path) => void (path === "N2.md" && vault.files.set("N2.md", "[[A]] two, and mine"));

    expect(await applyUndo(vault.app, entry)).toContain("only the links were updated: N1.md, N2.md.");
    expect(vault.files.get("N2.md")).toBe("[[A]] two, and mine");
  });

  it("keeps an edit that lands in a later note while an earlier one is restored", async () => {
    const vault = makeVault({ "A.md": "body", "N1.md": "[[A]] one", "N2.md": "[[A]] two", "N3.md": "[[A]] three" });
    const entry = await rename(vault);
    vault.files.set("N1.md", "[[B]] one, and mine");
    vault.onWrite = (path) => void (path === "N2.md" && vault.files.set("N3.md", "[[A]] three, and mine"));

    expect(await applyUndo(vault.app, entry)).toContain("only the links were updated: N1.md, N3.md.");
    expect(vault.files.get("N3.md")).toBe("[[A]] three, and mine");
  });

  it("is not stopped by a canvas that cannot be read", async () => {
    const vault = makeVault({ "A.md": "body", "N.md": "[[A]]" });
    const entry = await rename(vault);
    vault.files.set("Board.canvas", "{}");
    vault.onRead = (path) => {
      if (path === "Board.canvas") throw new Error("held by a sync program");
    };

    expect(await applyUndo(vault.app, entry)).toBe("Renamed B.md back to A.md.");
    expect(vault.files.get("N.md")).toBe("[[A]]");
  });

  it("keeps an edit that lands during the move, when Obsidian updates the links", async () => {
    const vault = makeVault({ "A.md": "body", "N1.md": "[[A]] one", "N2.md": "[[A]] two" });
    const entry = await rename(vault);
    vault.files.set("N1.md", "[[B]] one, and mine");
    const move = vault.app.fileManager.renameFile.bind(vault.app.fileManager);
    vault.app.fileManager.renameFile = async (file, to) => {
      await move(file, to);
      vault.files.set("N2.md", "[[A]] two, and mine");
    };

    expect(await applyUndo(vault.app, entry)).toContain("only the links were updated: N1.md, N2.md.");
    expect(vault.files.get("N2.md")).toBe("[[A]] two, and mine");
  });

  it.each([
    ["another wiki link", "[[A]] and [[Old]]", "[[A]] and [[New]]"],
    ["the link itself, to a note with the same name in another folder", "[[A]] two", "[[Elsewhere/A]] two"],
    ["a web address", "[[A]] [site](https://old.example)", "[[A]] [site](https://new.example)"],
  ])("keeps an edit during the move that changes only %s", async (_name, before, typed) => {
    const vault = makeVault({ "A.md": "body", "N1.md": "[[A]] one", "N2.md": before });
    const entry = await rename(vault);
    vault.files.set("N1.md", "[[B]] one, and mine");
    const move = vault.app.fileManager.renameFile.bind(vault.app.fileManager);
    vault.app.fileManager.renameFile = async (file, to) => {
      await move(file, to);
      vault.files.set("N2.md", typed);
    };

    expect(await applyUndo(vault.app, entry)).toContain("only the links were updated: N1.md, N2.md.");
    expect(vault.files.get("N2.md")).toBe(typed);
  });

  it("does not take an edit made while it waits for a canvas as the rename's own text", async () => {
    vi.useFakeTimers();
    const vault = makeVault({ "A.md": "body", "Board.canvas": '{"nodes":[{"file":"A.md"}]}', "N.md": "[[A]]" });
    const renamed = rename(vault);
    await vi.advanceTimersByTimeAsync(500);
    vault.files.set("N.md", "[[B]] and mine");
    await vi.advanceTimersByTimeAsync(3_000);

    await applyUndo(vault.app, await renamed);
    expect(vault.files.get("N.md")).toContain("and mine");
  });

  it("finds the file in a canvas that writes the slash as an escape", async () => {
    const vault = makeVault({ "A.md": "body" });
    const entry = await rename(vault);
    const canvas = '{"nodes":[{"file":"dir\\/B.md"}]}';
    vault.files.set("Board.canvas", canvas);
    vault.files.set("dir/B.md", "body");
    vault.files.delete("B.md");
    expect(await applyUndo(vault.app, { ...entry, kind: "rename", from: "dir/A.md", to: "dir/B.md" })).toContain("Board.canvas");
  });

  it("names a note it could not write, restores the others, and does not fail", async () => {
    const vault = makeVault({ "A.md": "body", "N1.md": "[[A]] one", "N2.md": "[[A]] two" });
    const entry = await rename(vault);
    vault.onWrite = (path) => {
      if (path === "N1.md") throw new Error("disk full");
    };

    expect(await applyUndo(vault.app, entry)).toBe("Renamed B.md back to A.md. The old links could not be written back in: N1.md. Check them.");
    expect(vault.files.get("N2.md")).toBe("[[A]] two");
  });

  it("names a canvas made after the rename that shows the file", async () => {
    const vault = makeVault({ "A.md": "body" });
    const entry = await rename(vault);
    vault.files.set("Board.canvas", '{"nodes":[{"file":"B.md"}]}');

    expect(await applyUndo(vault.app, entry)).toContain("only the links were updated: Board.canvas.");
  });

  it("waits once for all canvases that Obsidian does not update, not once for each", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const vault = makeVault({ "A.md": "body", ...Object.fromEntries([1, 2, 3].map((n) => [`C${n}.canvas`, '{"nodes":[{"file":"A.md"}]}'])) });
    const start = Date.now();
    let ended = 0;
    const renamed = rename(vault).then(() => (ended = Date.now()));
    // The digests run outside the fake clock: it goes on only while the undo really waits.
    while (ended === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      if (vi.getTimerCount() > 0) vi.advanceTimersByTime(50);
    }
    await renamed;

    expect(ended - start).toBeLessThan(2_100);
  });
});
