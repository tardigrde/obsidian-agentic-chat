import { TFolder, type App, type TAbstractFile } from "obsidian";
import { errorMessage } from "../../utils/errors";

export async function adapterPathExists(adapter: App["vault"]["adapter"], path: string): Promise<boolean> {
  try {
    return (await adapter?.exists(path)) === true;
  } catch {
    return false;
  }
}

export interface AdapterDeletionTarget {
  isFolder: boolean;
  childCount: number;
}

/**
 * Fail closed: classify via stat, never by elimination. A listing failure must
 * not demote a folder to the file path (which would trash a non-empty folder
 * past the recursive guard).
 */
export async function inspectAdapterTarget(
  adapter: App["vault"]["adapter"],
  path: string,
): Promise<AdapterDeletionTarget> {
  try {
    const stat = await adapter.stat(path);
    if (!stat) throw new Error(`File or folder not found: ${path}`);
    const isFolder = stat.type === "folder";
    return { isFolder, childCount: isFolder ? await countAdapterChildren(adapter, path) : 0 };
  } catch (error) {
    if (/not found/i.test(errorMessage(error))) throw error;
    throw new Error(
      `Cannot delete ${path}: unable to inspect it (${errorMessage(error)}). Refusing to guess file vs folder.`,
      { cause: error },
    );
  }
}

async function countAdapterChildren(adapter: App["vault"]["adapter"], path: string): Promise<number> {
  const listing = await adapter.list(path);
  return (listing?.folders?.length ?? 0) + (listing?.files?.length ?? 0);
}

export function adapterDeletionMessage(path: string, disposition: "trash" | "removed"): string {
  return disposition === "trash" ? `Moved ${path} to trash.` : `Deleted ${path} (bypassed trash).`;
}

/**
 * Trash one indexed file or empty folder with the user's trash setting, then
 * check that it is gone. Obsidian's system trash can return without moving
 * anything (a Linux desktop with no trash service), so a delete that did not
 * happen falls back to the vault's own `.trash` folder, then to permanent
 * removal. The caller reports the real outcome, never a delete that did not
 * happen. With Obsidian set to delete permanently, `trashFile` removes the
 * entry for good, so that is reported as "removed", not as trash.
 */
export async function trashVaultEntry(app: App, entry: TAbstractFile, options: { recursive?: boolean } = {}): Promise<"trash" | "removed"> {
  const path = entry.path;
  const isFolder = entry instanceof TFolder;
  const permanent = deletesPermanently(app);
  await app.fileManager.trashFile(entry);
  const adapter = app.vault.adapter;
  if (!(await stillOnDisk(adapter, path))) return permanent ? "removed" : "trash";
  try {
    await adapter.trashLocal(path);
  } catch {
    // Fall through to the existence check and permanent removal.
  }
  if (!(await stillOnDisk(adapter, path))) return "trash";
  if (isFolder) await removeFolder(adapter, path, options.recursive === true);
  else await adapter.remove(path);
  return "removed";
}

/**
 * Obsidian's "Deleted files" setting (`trashOption`): `system`, `local`, or
 * `none` (delete permanently). `getConfig` is not in the public typings.
 */
function deletesPermanently(app: App): boolean {
  const vault = app.vault as unknown as { getConfig?: (key: string) => unknown };
  return typeof vault.getConfig === "function" && vault.getConfig("trashOption") === "none";
}

/**
 * Strict existence check for the trash postcondition: a failed check throws,
 * so it is never read as "gone". An adapter without `exists` (no disk to
 * check) trusts `trashFile`.
 */
async function stillOnDisk(adapter: App["vault"]["adapter"] | undefined, path: string): Promise<boolean> {
  if (typeof adapter?.exists !== "function") return false;
  return (await adapter.exists(path)) === true;
}

/**
 * Trash an indexed folder bottom-up so non-empty deletes work without the
 * adapter. Resolves with every path that bypassed the trash (empty when all of
 * it went to the trash).
 */
export async function trashTreeFolderRecursive(app: App, folder: TFolder, signal?: AbortSignal): Promise<string[]> {
  const deleted = { bypassed: [] as string[], trashed: [] as string[] };
  await trashTreeInto(app, folder, deleted, signal);
  return deleted.bypassed;
}

/** The most bypassed paths a recursive delete message names one by one. */
const BYPASSED_PATHS_SHOWN = 20;

/**
 * The result of a recursive delete. A recursive delete has no per-file undo,
 * so the message names what bypassed the trash and is gone for good.
 */
export function recursiveDeletionMessage(path: string, bypassed: readonly string[]): string {
  if (bypassed.length === 0) return `Moved ${path} to trash.`;
  const shown = bypassed.slice(0, BYPASSED_PATHS_SHOWN).join(", ");
  const more = bypassed.length > BYPASSED_PATHS_SHOWN ? `, and ${bypassed.length - BYPASSED_PATHS_SHOWN} more` : "";
  return `Deleted ${path}. These bypassed the trash and are gone for good: ${shown}${more}.`;
}

/** Stop between entries; the error names what already went without the trash, as a failure part way does. */
function stopIfAborted(signal: AbortSignal | undefined, bypassed: readonly string[]): void {
  if (!signal?.aborted) return;
  throw new Error(bypassed.length > 0 ? `Aborted. Already deleted without trash: ${bypassed.join(", ")}.` : "Aborted.");
}

/**
 * Collects every path deleted so far, split by whether it went to the trash.
 * A failure part way through names them: a recursive delete has no per-file
 * undo, so the user must know what already changed.
 */
interface DeletedTreeEntries {
  bypassed: string[];
  trashed: string[];
}

async function trashTreeInto(app: App, folder: TFolder, deleted: DeletedTreeEntries, signal?: AbortSignal): Promise<void> {
  const step = async (entry: TAbstractFile): Promise<void> => {
    try {
      // A folder in an approved recursive delete may be removed without the trash.
      const disposition = await trashVaultEntry(app, entry, { recursive: true });
      (disposition === "removed" ? deleted.bypassed : deleted.trashed).push(entry.path);
    } catch (error) {
      const done = [
        deleted.trashed.length > 0 ? `Already moved to trash: ${deleted.trashed.join(", ")}.` : "",
        deleted.bypassed.length > 0 ? `Already deleted without trash: ${deleted.bypassed.join(", ")}.` : "",
      ].filter(Boolean);
      if (done.length === 0) throw error;
      throw new Error(`${errorMessage(error)} ${done.join(" ")}`, { cause: error });
    }
  };
  for (const child of [...folder.children]) {
    // Stop ends the run: do not start the next entry once the signal is aborted.
    stopIfAborted(signal, deleted.bypassed);
    if (child instanceof TFolder) await trashTreeInto(app, child, deleted, signal);
    else await step(child);
  }
  stopIfAborted(signal, deleted.bypassed);
  await step(folder);
}

/** Prefer trash for adapter-level deletes; fall back to permanent removal. */
export async function trashAdapterFile(app: App, path: string): Promise<"trash" | "removed"> {
  try {
    if (await app.vault.adapter.trashSystem(path)) return "trash";
  } catch {
    // Fall through to trashLocal / remove.
  }
  try {
    await app.vault.adapter.trashLocal(path);
    return "trash";
  } catch {
    // Fall through to permanent removal.
  }
  await app.vault.adapter.remove(path);
  return "removed";
}

/** Prefer trash for adapter-level folder deletes; fall back to rmdir. */
export async function trashAdapterFolder(app: App, path: string, recursive: boolean): Promise<"trash" | "removed"> {
  try {
    if (await app.vault.adapter.trashSystem(path)) return "trash";
  } catch {
    // Fall through to trashLocal / rmdir.
  }
  try {
    await app.vault.adapter.trashLocal(path);
    return "trash";
  } catch {
    // Fall through to permanent removal.
  }
  await removeFolder(app.vault.adapter, path, recursive);
  return "removed";
}

/**
 * Real Obsidian throws EISDIR for `rmdir(path, false)` on any folder, even an
 * empty one (F4-1). A recursive removal would also delete a file that arrived
 * after the caller's emptiness check, and no check before it closes that gap.
 * So without a trash a plain folder delete stops and deletes nothing; only an
 * approved recursive delete removes the folder.
 */
async function removeFolder(adapter: App["vault"]["adapter"], path: string, recursive: boolean): Promise<void> {
  if (!recursive) {
    throw new Error(`${path} could not be moved to the trash, so nothing was deleted. Delete the folder in Obsidian.`);
  }
  await adapter.rmdir(path, true);
}
