import { type App, TFile, TFolder, type TAbstractFile } from "obsidian";
import { normalizeVaultPath } from "../vault/path";
import { findVaultEntry } from "../vault/path-lookup";
import { renameVaultEntry } from "../vault/rename";
import { fnv1a32 } from "../utils/hash";
import { applyExactEditsPartial } from "../vault/edit";
import { sha256HexAsync } from "../utils/sha256";
import { errorMessage } from "../utils/errors";
import { ensureVaultFolder, ensureVaultParentFolder, pathUnderParent } from "../vault/storage";
import { adapterPathExists, trashVaultEntry } from "../tools/vault/adapter-trash";
import { bodyAfter, captureLinkedNotes, linkedNotesNow, noteText, refreshLinkedNotes, sameApartFromLinks, type LinkedNote, type UndoAfter } from "./undo-links";
export { UNDOABLE_TOOLS } from "../tools/tool-contracts";

/** A refusal to undo: the file changed since the agent, or its result cannot
 * be checked. `/undo` skips such an entry instead of blocking older changes. */
export class UndoRefusedError extends Error {}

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
  | { kind: "content"; path: string; before: string | null; beforeSummary?: FileBodySummary; after?: UndoAfter }
  /** `links` is in memory only: the texts of the notes whose links the rename can change. */
  | { kind: "rename"; from: string; to: string; links?: readonly LinkedNote[] }
  | { kind: "download"; path: string; after?: UndoAfter }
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
      const renamed = renameEntry(from, raw.newPath);
      // Without the texts, the undo still moves the file back.
      if (renamed) renamed.links = await captureLinkedNotes(app, renamed.from, renamed.to).catch(() => undefined);
      return renamed;
    }
    if (!rawPath) return null;
    if (toolName === "download_file") return { kind: "download", path: rawPath };
    // Heal an NFD spelling to the indexed entry and keep its canonical path,
    // so the undo entry reverts the file Obsidian actually indexed.
    const entry = findVaultEntry(app, rawPath) ?? null;
    const path = entry?.path ?? rawPath;
    const content = await readExistingContent(app, path, entry);
    // The inverse is text; restoring a binary file from it would corrupt it.
    if (content !== null && (await isBinaryFile(app, path))) return null;
    if (toolName === "write") return contentEntry(path, content, await writtenSummary((args as { content?: unknown })?.content));
    if (toolName === "edit") {
      return editableContentEntry(path, content, await editedAfter(content, (args as { edits?: unknown })?.edits));
    }
    if (toolName === "set_properties") return editableContentEntry(path, content, { kind: "unknown" });
    if (toolName === "delete") return deleteEntry(app, path, entry, content);
    return null;
  } catch {
    return null;
  }
}

function stringPath(value: unknown): string {
  return typeof value === "string" ? normalizeVaultPath(value) : "";
}

function renameEntry(from: string, newPath: unknown): Extract<UndoEntry, { kind: "rename" }> | null {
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
  // Not `cachedRead`: an old copy would lose what another program just wrote.
  const content = entry instanceof TFile ? await app.vault.read(entry) : null;
  if (content !== null) return content;
  // Stale tree: dot-folder files on disk but missing from the vault index.
  try {
    return await app.vault.adapter.read(path);
  } catch {
    // Not a readable file on disk; delete falls through to folder checks.
    return null;
  }
}

function contentEntry(path: string, content: string | null, after?: UndoAfter): UndoEntry {
  return {
    kind: "content",
    path,
    before: content,
    beforeSummary: content === null ? undefined : summarizeFileBody(content),
    after,
  };
}

function editableContentEntry(path: string, content: string | null, after?: UndoAfter): UndoEntry | null {
  // edit/frontmatter need the file to have existed; nothing to restore otherwise.
  if (content === null) return null;
  return { kind: "content", path, before: content, beforeSummary: summarizeFileBody(content), after };
}

/** Fingerprint of the body the write will leave: the undo compares it before the revert. */
async function writtenSummary(value: unknown): Promise<UndoAfter | undefined> {
  return typeof value === "string" ? bodyAfter(value) : undefined;
}

/**
 * Replace the capture-time prediction with what the tool actually left on
 * disk. Runs after a successful tool call (before the undo entry is pushed);
 * an unreadable result is `unknown`, never a blind revert.
 */
export async function refreshUndoAfter(app: App, entry: UndoEntry): Promise<void> {
  if (entry.kind === "rename") {
    // A note that cannot be read now: fall back to moving the file back only.
    if (entry.links) entry.links = await refreshLinkedNotes(app, entry.from, entry.to, entry.links).catch(() => undefined);
    return;
  }
  if (entry.kind === "download") {
    // The file lands under the folder's own spelling (NFC/NFD, case), which can differ from the one asked for.
    // The folder can be gone again: then the undo says that it cannot check the file.
    const parent = await ensureVaultParentFolder(app, entry.path).catch(() => undefined);
    if (parent !== undefined) entry.path = pathUnderParent(parent, entry.path);
    entry.after = await downloadAfter(app, entry.path);
    return;
  }
  if (entry.kind !== "content") return;
  const file = findVaultEntry(app, entry.path);
  if (!(file instanceof TFile)) {
    entry.after = { kind: "unknown" };
    return;
  }
  try {
    entry.after = await bodyAfter(await app.vault.read(file));
  } catch {
    entry.after = { kind: "unknown" };
  }
}

/**
 * Fingerprint of the body the edit will leave, from the same pure apply the
 * tool runs. `unknown` means the apply failed here: the tool may still succeed
 * on live content, so the undo must refuse rather than fall back to a blind
 * revert (only an old-session entry, with no field at all, keeps that).
 */
async function editedAfter(content: string | null, edits: unknown): Promise<UndoAfter | undefined> {
  if (content === null || !Array.isArray(edits)) return undefined;
  try {
    const result = applyExactEditsPartial(content, edits as Parameters<typeof applyExactEditsPartial>[1]);
    return result.failed.length === 0 ? await bodyAfter(result.content) : { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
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

/**
 * Revert a captured change. Returns a human summary; throws if the revert can't be applied.
 * `notes` gets what the user must check: an undo of many changes shows only these.
 */
export async function applyUndo(app: App, entry: UndoEntry, notes: string[] = []): Promise<string> {
  if (entry.kind === "rename") return applyRenameUndo(app, entry, notes);
  if (entry.kind === "delete") return applyDeleteUndo(app, entry);
  if (entry.kind === "delete_folder") return applyDeleteFolderUndo(app, entry);
  if (entry.kind === "download") return applyDownloadUndo(app, entry);
  return applyContentUndo(app, entry);
}

/** The one text for a refused undo: the file no longer holds what the agent left. */
function changedSinceUndo(path: string): string {
  return `${path} changed after the agent's change, so it was not reverted. Check the file; this undo entry was skipped, so the next /undo can revert the change before it.`;
}

/** The one text for an undo it can never apply safely, whatever the file holds now. */
function unknownUndoMessage(path: string): string {
  return `The agent's result for ${path} could not be checked, so it was not reverted: this change cannot be undone safely and the undo entry was skipped.`;
}

async function applyRenameUndo(app: App, entry: Extract<UndoEntry, { kind: "rename" }>, notes: string[]): Promise<string> {
  // The rename lands at the canonical parent, so `to` can differ from the indexed spelling (NFC/NFD).
  const file = findVaultEntry(app, entry.to);
  if (!(file instanceof TFile)) throw new Error(`${entry.to} no longer exists.`);
  await assertPathFree(app, file, entry);
  const done = `Renamed ${entry.to} back to ${entry.from}.`;
  if (!entry.links) {
    await renameVaultEntry(app, file, entry.from);
    return done;
  }
  const { untouched, changedSince } = await linkedNotesNow(app, file.path, entry.links);
  // Reading many notes takes time: a file can have come to the old path meanwhile.
  await assertPathFree(app, file, entry);
  // No link update when every old text is at hand: Obsidian would also rewrite notes that the rename never touched.
  if (changedSince.length === 0) await moveUndoFile(app, file, entry.from);
  else await renameVaultEntry(app, file, entry.from);
  const { edited, restores } = await plannedRestores(app, entry, untouched, changedSince.length > 0);
  const result = await restoreLinkedNotes(app, restores);
  const left = [...changedSince, ...edited, ...result.left];
  const { failed } = result;
  const own: string[] = [];
  if (left.length > 0) own.push(`Changed since the rename, so only the links were updated: ${shortList(left)}. Check them.`);
  if (failed.length > 0) own.push(`The old links could not be written back in: ${shortList(failed)}. Check them.`);
  notes.push(...own);
  return [done, ...own].join(" ");
}

interface LinkRestore {
  path: string;
  before: string;
  expected: string | undefined;
}

/** What each linked note must hold before its old text goes back, and the notes that got an edit during the move. */
async function plannedRestores(
  app: App,
  entry: Extract<UndoEntry, { kind: "rename" }>,
  notes: Awaited<ReturnType<typeof linkedNotesNow>>["untouched"],
  linksUpdated: boolean,
): Promise<{ edited: string[]; restores: LinkRestore[] }> {
  const edited: string[] = [];
  const restores: LinkRestore[] = [];
  for (const note of notes) {
    const path = note.path === entry.to ? entry.from : note.path;
    // After a move with link updates, a note holds the text Obsidian wrote. Read them all before the first restore.
    const now = linksUpdated ? await noteText(app, path) : note.now;
    // More than a link differs from the checked text: an edit came in during the move.
    if (now !== undefined && !sameApartFromLinks(now, note.now)) edited.push(path);
    else restores.push({ path, before: note.before, expected: now });
  }
  return { edited, restores };
}

async function restoreLinkedNotes(app: App, restores: readonly LinkRestore[]): Promise<{ left: string[]; failed: string[] }> {
  const left: string[] = [];
  const failed: string[] = [];
  for (const { path, before, expected } of restores) {
    try {
      if (!(await restoreLinkedNote(app, path, before, expected))) left.push(path);
    } catch {
      // The file is back: a failure here must not make the next /undo try the move again.
      failed.push(path);
    }
  }
  return { left, failed };
}

export function shortList(paths: readonly string[]): string {
  return paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
}

/** A new file may hold the original path now; renaming back would clobber it. */
async function assertPathFree(app: App, file: TFile, entry: Extract<UndoEntry, { kind: "rename" }>): Promise<void> {
  const occupant = findVaultEntry(app, entry.from);
  // A case- or normalization-only rename finds itself on a forgiving disk: that is no occupant.
  const sameEntry = occupant === file || entry.from.normalize("NFC").toLowerCase() === entry.to.normalize("NFC").toLowerCase();
  if ((occupant && !sameEntry) || (!sameEntry && (await adapterPathExists(app.vault.adapter, entry.from)))) {
    throw new Error(`${entry.from} already exists, so ${entry.to} was not renamed back.`);
  }
}

/** Put the old text back, unless the note no longer holds `expected`. */
async function restoreLinkedNote(app: App, path: string, before: string, expected: string | undefined): Promise<boolean> {
  const note = findVaultEntry(app, path);
  if (!(note instanceof TFile)) return false;
  let restored = false;
  await app.vault.process(note, (content) => {
    restored = content === expected;
    return restored ? before : content;
  });
  return restored;
}

async function downloadAfter(app: App, path: string): Promise<UndoAfter> {
  const file = findVaultEntry(app, path);
  if (!(file instanceof TFile)) return { kind: "unknown" };
  try {
    return await bodyAfter(new Uint8Array(await app.vault.readBinary(file)));
  } catch {
    return { kind: "unknown" };
  }
}

/** Remove a downloaded file, unless its bytes changed since: then it is the user's file. */
async function applyDownloadUndo(app: App, entry: Extract<UndoEntry, { kind: "download" }>): Promise<string> {
  const file = findVaultEntry(app, entry.path);
  if (!(file instanceof TFile)) return `${entry.path} was already gone.`;
  const now = await downloadAfter(app, entry.path);
  if (entry.after?.kind !== "body" || now.kind !== "body") throw new UndoRefusedError(unknownUndoMessage(entry.path));
  if (now.sha256 !== entry.after.sha256) throw new UndoRefusedError(changedSinceUndo(entry.path));
  const disposition = await trashVaultEntry(app, file);
  return `Removed the download ${entry.path}${disposition === "trash" ? " (moved to the trash)" : " (bypassed trash)"}.`;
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
 * old session has no after field and keeps the old behavior.
 */
async function assertUnchangedSinceAgent(entry: Extract<UndoEntry, { kind: "content" }>, body: string): Promise<void> {
  // A new entry whose after body could not be determined is never reverted blind.
  if (!entry.after) return;
  if (entry.after.kind === "unknown") throw new UndoRefusedError(unknownUndoMessage(entry.path));
  if (body.length !== entry.after.length) throw new UndoRefusedError(changedSinceUndo(entry.path));
  const digest = await sha256HexAsync(body);
  if (digest === null) throw new UndoRefusedError(unknownUndoMessage(entry.path));
  if (digest !== entry.after.sha256) throw new UndoRefusedError(changedSinceUndo(entry.path));
}

async function applyContentUndo(app: App, entry: Extract<UndoEntry, { kind: "content" }>): Promise<string> {
  const existing = findVaultEntry(app, entry.path);
  if (entry.before === null) {
    if (existing instanceof TFile) return removeCreatedFile(app, entry, existing);
    return `Nothing to undo for ${entry.path}.`;
  }
  if (existing instanceof TFile) {
    if (!entry.after) {
      await app.vault.process(existing, () => entry.before ?? "");
    } else {
      // Hash outside the atomic transform, then require the content to still be
      // the exact snapshot inside it, so an edit between the two cannot slip in.
      const current = await app.vault.read(existing);
      await assertUnchangedSinceAgent(entry, current);
      await app.vault.process(existing, (content) => {
        if (content !== current) throw new UndoRefusedError(changedSinceUndo(entry.path));
        return entry.before ?? "";
      });
    }
  } else {
    await ensureVaultParentFolder(app, entry.path);
    await app.vault.create(entry.path, entry.before);
  }
  return `Reverted ${entry.path}.`;
}

/** Move a file aside before removing it, so the compare runs on the moved
 * content and a later edit is either refused or left at the original path. */
async function removeCreatedFile(
  app: App,
  entry: Extract<UndoEntry, { kind: "content" }>,
  existing: TFile,
): Promise<string> {
  // Refuse an uncheckable result before moving the file anywhere.
  if (entry.after?.kind === "unknown") throw new UndoRefusedError(unknownUndoMessage(entry.path));
  const tempPath = await scratchUndoPath(app, entry.path);
  try {
    await moveUndoFile(app, existing, tempPath);
  } catch (error) {
    const stranded = await restoreMovedFile(app, tempPath, entry.path);
    throw stranded ? strandedUndoError(error, stranded) : error;
  }
  const moved = findVaultEntry(app, tempPath);
  if (!(moved instanceof TFile)) throw new Error(`Could not move ${entry.path} aside to remove it.`);
  try {
    const snapshot = await app.vault.read(moved);
    await assertUnchangedSinceAgent(entry, snapshot);
    // The digest yielded above: require the same snapshot immediately before trashing.
    if ((await app.vault.read(moved)) !== snapshot) throw new UndoRefusedError(changedSinceUndo(entry.path));
  } catch (error) {
    const stranded = await restoreMovedFile(app, tempPath, entry.path);
    throw stranded ? strandedUndoError(error, stranded) : error;
  }
  let disposition: "trash" | "removed";
  try {
    disposition = await trashVaultEntry(app, moved);
  } catch (error) {
    const stranded = await restoreMovedFile(app, tempPath, entry.path);
    throw stranded ? strandedUndoError(error, stranded) : error;
  }
  const how = disposition === "trash" ? `, trashed as ${moved.path}` : ", bypassed trash";
  return `Removed ${entry.path} (it didn't exist before${how}).`;
}

interface StrandedMove {
  tempPath: string;
  originalPath: string;
  originalOccupied: boolean;
}

/** Put a moved file back; returns the state to report when it is not back at the original. */
async function restoreMovedFile(app: App, movedPath: string, originalPath: string): Promise<StrandedMove | undefined> {
  const moved = findVaultEntry(app, movedPath);
  if (!(moved instanceof TFile)) return undefined;
  if (findVaultEntry(app, originalPath)) {
    return { tempPath: moved.path, originalPath, originalOccupied: true };
  }
  try {
    await moveUndoFile(app, moved, originalPath);
    return undefined;
  } catch {
    // A move can throw after it already landed; report what the vault now holds.
    const left = findVaultEntry(app, movedPath);
    const occupant = findVaultEntry(app, originalPath);
    if (!(left instanceof TFile) && occupant) return undefined;
    const tempPath = left instanceof TFile ? left.path : moved.path;
    if (occupant) return { tempPath, originalPath, originalOccupied: true };
    return left instanceof TFile ? { tempPath, originalPath, originalOccupied: false } : undefined;
  }
}

function strandedUndoError(error: unknown, stranded: StrandedMove): Error {
  const where = stranded.originalOccupied
    ? `The file remains at ${stranded.tempPath}; ${stranded.originalPath} is occupied, so move it there after freeing that path.`
    : `The file remains at ${stranded.tempPath}; move it back to ${stranded.originalPath}.`;
  const message = `${errorMessage(error)} ${where}`;
  return error instanceof UndoRefusedError ? new UndoRefusedError(message) : new Error(message, { cause: error });
}

async function moveUndoFile(app: App, file: TFile, newPath: string): Promise<void> {
  const vaultRename = (app.vault as unknown as {
    rename?: (file: TFile, newPath: string) => Promise<void>;
  }).rename;
  if (typeof vaultRename === "function") {
    await vaultRename.call(app.vault, file, newPath);
    return;
  }
  await app.fileManager.renameFile(file, newPath);
}

async function scratchUndoPath(app: App, path: string): Promise<string> {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  for (let index = 0; index < 1000; index += 1) {
    const candidate = `${dir}${name}.undo-${index}`;
    if (!findVaultEntry(app, candidate) && !(await adapterPathExists(app.vault.adapter, candidate))) return candidate;
  }
  throw new Error(`Could not find a temporary name to undo ${path}.`);
}

/** How `/undo` names a change it cannot revert. */
export function undoBarrierLabel(toolName: string, args: unknown): string {
  const path = (args as { path?: unknown } | null)?.path;
  return typeof path === "string" ? `${toolName} ${path}` : toolName;
}
