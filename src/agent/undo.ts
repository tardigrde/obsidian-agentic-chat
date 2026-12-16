import { type App, TFile, TFolder, type TAbstractFile } from "obsidian";
import { normalizeVaultPath } from "../vault/path";
import { findVaultEntry } from "../vault/path-lookup";
import { renameVaultEntry } from "../vault/rename";
import { fnv1a32 } from "../utils/hash";
import { applyExactEditsPartial } from "../vault/edit";
import { ensureVaultFolder, ensureVaultParentFolder } from "../vault/storage";
import { adapterPathExists, trashVaultEntry } from "../tools/vault/adapter-trash";
export { UNDOABLE_TOOLS } from "../tools/tool-contracts";

/** Compact fingerprint of a file body for log slimming. The hash is FNV-1a —
 * not cryptographic, just stable + fast + sync — so it's safe to import in
 * mobile and runs in the edit path without blocking. */
export interface FileBodySummary {
  hash: string;
  length: number;
}

/** A reversible record of one mutating vault tool call. `beforeSummary` is
 * the slim shadow persisted to the session log; the in-memory `before` body
 * is always set (used by `/undo`). The session-manager drops `before` from
 * non-first checkpoints before writing to JSONL. */
export type UndoEntry =
  | { kind: "content"; path: string; before: string | null; beforeSummary?: FileBodySummary; afterSummary?: FileBodySummary; afterUnknown?: true }
  | { kind: "rename"; from: string; to: string }
  | { kind: "delete"; path: string; before: string; beforeSummary?: FileBodySummary }
  | { kind: "delete_folder"; path: string };

/** FNV-1a 32-bit hash, base-36. Used as a stable fingerprint for file
 * bodies; collision risk is acceptable for log-slimming diff detection. */
function fnv1a(body: string): string {
  return fnv1a32(body, { codePoints: true }).toString(36);
}

export function summarizeFileBody(body: string): FileBodySummary {
  return { hash: fnv1a(body), length: body.length };
}

/**
 * Capture the inverse of a mutating tool call *before* it runs. Best-effort:
 * returns null on any failure (e.g. a stub app in tests), so undo capture can
 * never break a tool call.
 */
export async function captureUndo(app: App, toolName: string, args: unknown): Promise<UndoEntry | null> {
  try {
    const raw = (args ?? {}) as { path?: unknown; newPath?: unknown };
    const rawPath = stringPath(raw.path);
    if (toolName === "rename") {
      const from = rawPath ? (findVaultEntry(app, rawPath)?.path ?? rawPath) : "";
      return renameEntry(from, raw.newPath);
    }
    if (!rawPath) return null;
    // Heal an NFD spelling to the indexed entry and keep its canonical path,
    // so the undo entry reverts the file Obsidian actually indexed.
    const entry = findVaultEntry(app, rawPath) ?? null;
    const path = entry?.path ?? rawPath;
    const content = await readExistingContent(app, path, entry);
    // The inverse is text; restoring a binary file from it would corrupt it.
    if (content !== null && (await isBinaryFile(app, path))) return null;
    if (toolName === "write") return contentEntry(path, content, writtenSummary((args as { content?: unknown })?.content));
    if (toolName === "edit") {
      const after = editedAfter(content, (args as { edits?: unknown })?.edits);
      return editableContentEntry(path, content, after.summary, after.unknown);
    }
    if (toolName === "set_properties") return editableContentEntry(path, content);
    if (toolName === "delete") return deleteEntry(app, path, entry, content);
    return null;
  } catch {
    return null;
  }
}

function stringPath(value: unknown): string {
  return typeof value === "string" ? normalizeVaultPath(value) : "";
}

function renameEntry(from: string, newPath: unknown): UndoEntry | null {
  const to = stringPath(newPath);
  return from && to ? { kind: "rename", from, to } : null;
}

/** Whether the bytes on disk are not UTF-8 text. */
async function isBinaryFile(app: App, path: string): Promise<boolean> {
  if (typeof app.vault.adapter?.readBinary !== "function") return false;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await app.vault.adapter.readBinary(path));
  } catch {
    return false; // The text read worked; a failed second read proves nothing.
  }
  if (bytes.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

/** Read a file body from the vault index, falling back to a direct disk read. */
async function readExistingContent(app: App, path: string, entry: TAbstractFile | null): Promise<string | null> {
  const content = entry instanceof TFile ? await app.vault.cachedRead(entry) : null;
  if (content !== null) return content;
  // Stale tree: dot-folder files on disk but missing from the vault index.
  try {
    return await app.vault.adapter.read(path);
  } catch {
    // Not a readable file on disk; delete falls through to folder checks.
    return null;
  }
}

function contentEntry(path: string, content: string | null, after?: FileBodySummary): UndoEntry {
  return {
    kind: "content",
    path,
    before: content,
    beforeSummary: content === null ? undefined : summarizeFileBody(content),
    afterSummary: after,
  };
}

function editableContentEntry(path: string, content: string | null, after?: FileBodySummary, unknown?: true): UndoEntry | null {
  // edit/frontmatter need the file to have existed; nothing to restore otherwise.
  if (content === null) return null;
  return {
    kind: "content",
    path,
    before: content,
    beforeSummary: summarizeFileBody(content),
    afterSummary: after,
    ...(unknown ? { afterUnknown: true as const } : {}),
  };
}

/** Fingerprint of the body the write will leave: the undo compares it before the revert. */
function writtenSummary(value: unknown): FileBodySummary | undefined {
  return typeof value === "string" ? summarizeFileBody(value) : undefined;
}

/**
 * Fingerprint of the body the edit will leave, from the same pure apply the
 * tool runs. `unknown` means the apply failed here: the tool may still succeed
 * on live content, so the undo must refuse rather than fall back to a blind
 * revert (only an old-session entry, with no field at all, keeps that).
 */
function editedAfter(content: string | null, edits: unknown): { summary?: FileBodySummary; unknown?: true } {
  if (content === null || !Array.isArray(edits)) return {};
  try {
    const result = applyExactEditsPartial(content, edits as Parameters<typeof applyExactEditsPartial>[1]);
    return result.failed.length === 0 ? { summary: summarizeFileBody(result.content) } : { unknown: true };
  } catch {
    return { unknown: true };
  }
}

async function deleteEntry(
  app: App,
  path: string,
  entry: TAbstractFile | null,
  content: string | null,
): Promise<UndoEntry | null> {
  if (content !== null) return { kind: "delete", path, before: content, beforeSummary: summarizeFileBody(content) };
  // Restoring an empty folder is only true when the disk agrees it was empty.
  if (entry instanceof TFolder) {
    const empty = entry.children.length === 0 && (typeof app.vault.adapter?.list !== "function" || (await isEmptyFolderOnDisk(app, path)));
    return empty ? { kind: "delete_folder", path } : null;
  }
  // Stale-tree empty folder: confirm on disk so /undo can restore it.
  if (await isEmptyFolderOnDisk(app, path)) return { kind: "delete_folder", path };
  return null;
}

async function isEmptyFolderOnDisk(app: App, path: string): Promise<boolean> {
  try {
    const listing = await app.vault.adapter.list(path);
    return (listing?.folders?.length ?? 0) + (listing?.files?.length ?? 0) === 0;
  } catch {
    // Not a folder on disk; nothing undoable.
    return false;
  }
}

/** Revert a captured change. Returns a human summary; throws if the revert can't be applied. */
export async function applyUndo(app: App, entry: UndoEntry): Promise<string> {
  if (entry.kind === "rename") return applyRenameUndo(app, entry);
  if (entry.kind === "delete") return applyDeleteUndo(app, entry);
  if (entry.kind === "delete_folder") return applyDeleteFolderUndo(app, entry);
  return applyContentUndo(app, entry);
}

/** The one text for a refused undo: the file no longer holds what the agent left. */
function changedSinceUndo(path: string): string {
  return `${path} changed after the agent's change, so it was not reverted. Revert or re-save your edit and run /undo again, or start a new chat to clear the undo history.`;
}

async function applyRenameUndo(app: App, entry: Extract<UndoEntry, { kind: "rename" }>): Promise<string> {
  const file = app.vault.getAbstractFileByPath(entry.to);
  if (!(file instanceof TFile)) throw new Error(`${entry.to} no longer exists.`);
  // A new file may hold the original path now; renaming back would clobber it.
  const occupant = app.vault.getAbstractFileByPath(entry.from);
  // A case-only rename finds itself on a case-insensitive disk: that is no occupant.
  if (occupant || (entry.from.toLowerCase() !== entry.to.toLowerCase() && (await adapterPathExists(app.vault.adapter, entry.from)))) {
    throw new Error(`${entry.from} already exists, so ${entry.to} was not renamed back.`);
  }
  await renameVaultEntry(app, file, entry.from);
  return `Renamed ${entry.to} back to ${entry.from}.`;
}

async function applyDeleteUndo(app: App, entry: Extract<UndoEntry, { kind: "delete" }>): Promise<string> {
  await ensureVaultParentFolder(app, entry.path);
  await app.vault.create(entry.path, entry.before);
  return `Restored ${entry.path}.`;
}

async function applyDeleteFolderUndo(app: App, entry: Extract<UndoEntry, { kind: "delete_folder" }>): Promise<string> {
  // A concurrent undo of the same folder is absorbed as already restored.
  await ensureVaultFolder(app, entry.path);
  return `Restored folder ${entry.path}.`;
}

/**
 * Owner decision D3: never overwrite a later user edit. An entry saved by an
 * old session has no afterSummary and keeps the old behavior.
 */
function assertUnchangedSinceAgent(entry: Extract<UndoEntry, { kind: "content" }>, body: string): void {
  // A new entry whose after body could not be predicted is never reverted blind.
  if (entry.afterUnknown) throw new Error(changedSinceUndo(entry.path));
  if (!entry.afterSummary) return;
  const now = summarizeFileBody(body);
  if (now.hash !== entry.afterSummary.hash || now.length !== entry.afterSummary.length) throw new Error(changedSinceUndo(entry.path));
}

async function applyContentUndo(app: App, entry: Extract<UndoEntry, { kind: "content" }>): Promise<string> {
  const existing = findVaultEntry(app, entry.path);
  if (entry.before === null) {
    if (existing instanceof TFile) {
      // No compare-and-trash: check the freshest read right before it.
      assertUnchangedSinceAgent(entry, await app.vault.read(existing));
      const disposition = await trashVaultEntry(app, existing);
      const how = disposition === "trash" ? "" : ", bypassed trash";
      return `Removed ${entry.path} (it didn't exist before${how}).`;
    }
    return `Nothing to undo for ${entry.path}.`;
  }
  if (existing instanceof TFile) {
    // The compare runs on the live content inside the atomic transform, so an
    // edit between the check and the write cannot slip in (same as write).
    await app.vault.process(existing, (content) => {
      assertUnchangedSinceAgent(entry, content);
      return entry.before ?? "";
    });
  } else {
    await ensureVaultParentFolder(app, entry.path);
    await app.vault.create(entry.path, entry.before);
  }
  return `Reverted ${entry.path}.`;
}
