import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { captureUndo, refreshUndoAfter, summarizeFileBody } from "../../../src/agent/undo";
import {
  createFileCheckpoint,
  createFileCheckpointFromUndo,
  restoreFileCheckpoint,
} from "../../../src/agent/file-checkpoints";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { parseSessionEntries, type SessionEntry } from "../../../src/session/jsonl";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };
const FIXED_NOW = Date.UTC(2026, 5, 26, 10, 0, 0);

function makeCheckpointApp(
  initial: Record<string, string> = {},
  initialFolders: string[] = [],
): { app: App; files: Map<string, string>; folders: Set<string> } {
  const files = new Map<string, string>(Object.entries(initial));
  const folders = new Set<string>(["", ...initialFolders]);
  for (const path of files.keys()) ensureParentFolders(path);

  function ensureParentFolders(path: string): void {
    const segments = path.split("/").slice(0, -1);
    let current = "";
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment;
      folders.add(current);
    }
  }

  function fileFor(path: string): TFile | null {
    if (!files.has(path)) return null;
    const file = new TFile();
    file.path = path;
    file.name = path.split("/").pop() ?? path;
    return file;
  }

  function folderFor(path: string): TFolder | null {
    if (!folders.has(path)) return null;
    const folder = new TFolder();
    folder.path = path;
    folder.name = path.split("/").pop() ?? path;
    folder.children = [];
    return folder;
  }

  const app = {
    vault: {
      getAbstractFileByPath: (path: string) => fileFor(path) ?? folderFor(path),
      cachedRead: async (file: TFile) => files.get(file.path) ?? "",
      read: async (file: TFile) => files.get(file.path) ?? "",
      process: async (file: TFile, fn: (content: string) => string) => {
        const next = fn(files.get(file.path) ?? "");
        files.set(file.path, next);
        return next;
      },
      create: async (path: string, content: string) => {
        ensureParentFolders(path);
        files.set(path, content);
        return fileFor(path);
      },
      createFolder: async (path: string) => void folders.add(path),
      getFolderByPath: (path: string) => (folders.has(path) ? { path } : null),
      getConfig: () => false,
      setConfig: () => undefined,
    },
    fileManager: {
      renameFile: async (file: TFile, newPath: string) => {
        const content = files.get(file.path);
        if (content === undefined) throw new Error(`${file.path} no longer exists.`);
        ensureParentFolders(newPath);
        files.delete(file.path);
        files.set(newPath, content);
      },
      trashFile: async (file: TFile) => void files.delete(file.path),
    },
  } as unknown as App;

  return { app, files, folders };
}

describe("file checkpoints", () => {
  it("restores an overwritten file from a content checkpoint", async () => {
    const { app, files } = makeCheckpointApp({ "Notes/A.md": "before" });
    const checkpoint = createFileCheckpointFromUndo({
      toolCallId: "call-1",
      toolName: "write",
      undo: { kind: "content", path: "Notes/A.md", before: "before" },
      now: () => FIXED_NOW,
    });
    files.set("Notes/A.md", "after");

    const result = await restoreFileCheckpoint(app, checkpoint);

    expect(result.ok).toBe(true);
    expect(result.summary).toBe("Reverted Notes/A.md.");
    expect(files.get("Notes/A.md")).toBe("before");
  });

  it("removes a file created by a write checkpoint", async () => {
    const { app, files } = makeCheckpointApp();
    const checkpoint = createFileCheckpointFromUndo({
      toolCallId: "call-new",
      toolName: "write",
      undo: { kind: "content", path: "Notes/New.md", before: null },
      now: () => FIXED_NOW,
    });
    files.set("Notes/New.md", "created");

    const result = await restoreFileCheckpoint(app, checkpoint);

    expect(result.ok).toBe(true);
    expect(result.summary).toBe("Removed Notes/New.md (it didn't exist before, trashed as Notes/New.md.undo-0).");
    expect(files.has("Notes/New.md")).toBe(false);
  });

  it("restores multi-file checkpoints newest entry first", async () => {
    const { app, files } = makeCheckpointApp({ "A.md": "old a", "B.md": "old b" });
    const checkpoint = createFileCheckpoint({
      toolCallId: "call-many",
      toolName: "batch",
      entries: [
        { kind: "content", path: "A.md", before: "old a" },
        { kind: "content", path: "B.md", before: "old b" },
      ],
      now: () => FIXED_NOW,
    });
    files.set("A.md", "new a");
    files.set("B.md", "new b");

    const result = await restoreFileCheckpoint(app, checkpoint);

    expect(result.ok).toBe(true);
    expect(result.summary).toBe("Undid 2 changes.");
    expect(files.get("A.md")).toBe("old a");
    expect(files.get("B.md")).toBe("old b");
  });

  it("rewinds rename and delete checkpoints", async () => {
    const { app, files, folders } = makeCheckpointApp({ "Old.md": "body", "Deleted.md": "gone" }, ["Empty"]);
    await app.fileManager.renameFile(Object.assign(new TFile(), { path: "Old.md" }), "New.md");
    files.delete("Deleted.md");
    folders.delete("Empty");
    const checkpoint = createFileCheckpoint({
      toolCallId: "call-move-delete",
      toolName: "batch",
      entries: [
        { kind: "rename", from: "Old.md", to: "New.md" },
        { kind: "delete", path: "Deleted.md", before: "gone" },
        { kind: "delete_folder", path: "Empty" },
      ],
      now: () => FIXED_NOW,
    });

    const result = await restoreFileCheckpoint(app, checkpoint);

    expect(result.ok).toBe(true);
    expect(files.get("Old.md")).toBe("body");
    expect(files.has("New.md")).toBe(false);
    expect(files.get("Deleted.md")).toBe("gone");
    expect(folders.has("Empty")).toBe(true);
  });

  it("captures frontmatter updates as restorable content checkpoints", async () => {
    const before = "---\nstatus: draft\n---\nBody";
    const after = "---\nstatus: done\n---\nBody";
    const { app, files } = makeCheckpointApp({ "Note.md": before });
    const undo = await captureUndo(app, "set_properties", { path: "Note.md", properties: { status: "done" } });
    if (!undo) throw new Error("expected set_properties to capture undo");
    files.set("Note.md", after);
    await refreshUndoAfter(app, undo); // what the controller does after a successful tool call

    const result = await restoreFileCheckpoint(
      app,
      createFileCheckpointFromUndo({ toolCallId: "call-fm", toolName: "set_properties", undo }),
    );

    expect(result.ok).toBe(true);
    expect(files.get("Note.md")).toBe(before);
  });

  it("persists checkpoints in session JSONL for reload/export", async () => {
    const adapter = new MemoryAdapter();
    const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await manager.createSession(DEFAULTS);
    const checkpoint = createFileCheckpointFromUndo({
      toolCallId: "call-jsonl",
      toolName: "write",
      undo: { kind: "content", path: "Notes/A.md", before: "old" },
      now: () => FIXED_NOW,
    });

    await manager.appendFileCheckpoint(checkpoint);

    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    expect(entries.filter((entry) => entry.type === "file_checkpoint")).toEqual([
      expect.objectContaining({ type: "file_checkpoint", checkpoint }),
    ]);
  });

  it("keeps the full body on the first checkpoint per path, then drops it for subsequent ones", async () => {
    const adapter = new MemoryAdapter();
    const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await manager.createSession(DEFAULTS);

    const first = createFileCheckpointFromUndo({
      toolCallId: "call-1",
      toolName: "write",
      undo: { kind: "content", path: "Notes/A.md", before: "first body", beforeSummary: summarizeFileBody("first body") },
      now: () => FIXED_NOW,
    });
    const second = createFileCheckpointFromUndo({
      toolCallId: "call-2",
      toolName: "write",
      undo: { kind: "content", path: "Notes/A.md", before: "second body", beforeSummary: summarizeFileBody("second body") },
      now: () => FIXED_NOW,
    });
    const otherFile = createFileCheckpointFromUndo({
      toolCallId: "call-3",
      toolName: "write",
      undo: { kind: "content", path: "Notes/B.md", before: "B body", beforeSummary: summarizeFileBody("B body") },
      now: () => FIXED_NOW,
    });

    await manager.appendFileCheckpoint(first);
    await manager.appendFileCheckpoint(second);
    await manager.appendFileCheckpoint(otherFile);

    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "")
      .filter((entry): entry is Extract<SessionEntry, { type: "file_checkpoint" }> => entry.type === "file_checkpoint")
      .map((entry) => entry.checkpoint);

    expect(entries).toHaveLength(3);

    // First per path: full body preserved for /undo reconstruction.
    const firstEntry = entries[0]?.entries[0] as { kind: string; before?: string; beforeSummary?: { length: number } };
    expect(firstEntry.kind).toBe("content");
    expect(firstEntry.before).toBe("first body");
    expect(firstEntry.beforeSummary?.length).toBe("first body".length);

    // Second per same path: body dropped, summary kept for audit visibility.
    const secondEntry = entries[1]?.entries[0] as { kind: string; before?: string; beforeSummary?: { length: number } };
    expect(secondEntry.kind).toBe("content");
    expect(secondEntry.before).toBeUndefined();
    expect(secondEntry.beforeSummary?.length).toBe("second body".length);

    // Different path: first checkpoint is full again.
    const otherEntry = entries[2]?.entries[0] as { kind: string; before?: string; beforeSummary?: { length: number } };
    expect(otherEntry.kind).toBe("content");
    expect(otherEntry.before).toBe("B body");

    // The original in-memory checkpoints (which the controller keeps for /undo)
    // are untouched: every entry still carries its full body.
    expect(first.entries[0]).toMatchObject({ before: "first body" });
    expect(second.entries[0]).toMatchObject({ before: "second body" });
  });

  it("slims the entry body but leaves rename and delete_folder entries intact", async () => {
    const adapter = new MemoryAdapter();
    const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await manager.createSession(DEFAULTS);

    // First checkpoint for the path: full body.
    await manager.appendFileCheckpoint(
      createFileCheckpoint({
        toolCallId: "call-1",
        toolName: "batch",
        entries: [{ kind: "content", path: "Notes/A.md", before: "old a", beforeSummary: summarizeFileBody("old a") }],
        now: () => FIXED_NOW,
      }),
    );

    // Second: multi-entry — content is slimmed, rename + delete_folder pass through.
    await manager.appendFileCheckpoint(
      createFileCheckpoint({
        toolCallId: "call-2",
        toolName: "batch",
        entries: [
          { kind: "rename", from: "Notes/Old.md", to: "Notes/New.md", links: [{ path: "Notes/Linked.md", before: "see [[Old]]" }] },
          { kind: "content", path: "Notes/A.md", before: "newer a", beforeSummary: summarizeFileBody("newer a") },
          { kind: "delete_folder", path: "Notes/Empty" },
        ],
        now: () => FIXED_NOW,
      }),
    );

    const second = parseSessionEntries(adapter.files.get(info.path) ?? "")
      .filter((entry): entry is Extract<SessionEntry, { type: "file_checkpoint" }> => entry.type === "file_checkpoint")
      .map((entry) => entry.checkpoint)[1];
    expect(second?.entries).toHaveLength(3);
    expect(second?.entries[0]).toEqual({ kind: "rename", from: "Notes/Old.md", to: "Notes/New.md" });
    const slimContent = second?.entries[1] as { before?: string; beforeSummary?: { length: number } };
    expect(slimContent.before).toBeUndefined();
    expect(slimContent.beforeSummary?.length).toBe("newer a".length);
    expect(second?.entries[2]).toEqual({ kind: "delete_folder", path: "Notes/Empty" });
  });

  it("reports partial restore failures without hiding successful restores", async () => {
    const { app, files } = makeCheckpointApp({ "B.md": "old b" });
    files.set("B.md", "new b");
    const checkpoint = createFileCheckpoint({
      toolCallId: "call-partial",
      toolName: "batch",
      entries: [
        { kind: "rename", from: "Old.md", to: "Missing.md" },
        { kind: "content", path: "B.md", before: "old b" },
      ],
      now: () => FIXED_NOW,
    });

    const result = await restoreFileCheckpoint(app, checkpoint);

    expect(result.ok).toBe(false);
    expect(result.restored).toEqual(["Reverted B.md."]);
    expect(result.failed).toEqual([expect.objectContaining({ error: "Missing.md no longer exists." })]);
    expect(result.summary).toBe("Undid 1 change, 1 not. Not possible now: Missing.md no longer exists. Fix this and run /undo again.");
    expect(files.get("B.md")).toBe("old b");
  });

  it("goes past a change that cannot be restored now, and keeps it with the older changes of the same notes", async () => {
    const { app, files } = makeCheckpointApp({ "Free.md": "new free", "Old.md": "new old", "Linked.md": "new linked", "C.md": "new c" });
    const content = (path: string, before: string) => ({ kind: "content", path, before }) as const;
    const free = content("Free.md", "old free");
    const sameNote = content("Old.md", "old old");
    const linked = content("Linked.md", "old linked");
    const stuck = { kind: "rename", from: "Old.md", to: "Missing.md", links: [{ path: "Linked.md", before: "x" }] } as const;
    const checkpoint = createFileCheckpoint({ toolCallId: "group", toolName: "batch", entries: [free, sameNote, linked, stuck, content("C.md", "old c")] });

    const result = await restoreFileCheckpoint(app, checkpoint);

    expect(result.remaining).toEqual([sameNote, linked, stuck]);
    expect([files.get("C.md"), files.get("Free.md"), files.get("Old.md"), files.get("Linked.md")]).toEqual(["old c", "old free", "new old", "new linked"]);
    expect(result.summary).toBe("Undid 2 changes, 3 not. Not possible now: Missing.md no longer exists. Fix this and run /undo again.");
  });

  it("keeps a change that waits only through another waiting change", async () => {
    const { app, files } = makeCheckpointApp({ "Q.md": "q", "L.md": "new l" });
    const linked = { kind: "content", path: "L.md", before: "old l" } as const;
    const waits = { kind: "rename", from: "P.md", to: "Q.md", links: [{ path: "L.md", before: "x" }] } as const;
    const stuck = { kind: "rename", from: "P.md", to: "Missing.md" } as const;

    const result = await restoreFileCheckpoint(app, createFileCheckpoint({ toolCallId: "chain", toolName: "batch", entries: [linked, waits, stuck] }));

    expect(result.remaining).toEqual([linked, waits, stuck]);
    expect(files.get("L.md")).toBe("new l");
  });

  it("skips a note the user changed and restores the rest of the group", async () => {
    const { app, files } = makeCheckpointApp({ "A.md": "old a", "B.md": "old b" });
    const entries = [await captureUndo(app, "write", { path: "A.md", content: "new a" }), await captureUndo(app, "write", { path: "B.md", content: "new b" })];
    files.set("A.md", "new a");
    files.set("B.md", "typed by the user");

    const result = await restoreFileCheckpoint(app, createFileCheckpoint({ toolCallId: "group", toolName: "batch", entries: entries.filter((entry) => entry !== null) }));

    expect(result.remaining).toEqual([]);
    expect(result.summary).toBe("Undid 1 change, 1 not. Kept, because the text is no longer what the agent left: B.md.");
    expect(files.get("A.md")).toBe("old a");
    expect(files.get("B.md")).toBe("typed by the user");
  });
});
