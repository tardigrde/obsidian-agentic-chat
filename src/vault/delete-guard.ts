import { TFolder, type App } from "obsidian";
import { errorMessage } from "../utils/errors";
import type { IgnoreMatcher } from "./ignore";
import { pluginsFolderHit } from "./path";
import { findVaultEntry } from "./path-lookup";

/** A rule refused the delete (as opposed to a failure to look at the folder). */
export class DeleteRefusedError extends Error {}

/**
 * A recursive delete takes everything below the folder, so each descendant must
 * pass the same rules as a direct delete. Walks the disk (dot-files are not in
 * the index) and the index. The message names no private path.
 */
export async function assertDeletableTree(
  app: App,
  root: string,
  isIgnored: IgnoreMatcher,
  pluginsFolder?: string,
): Promise<void> {
  const check = (path: string): void => {
    if (isIgnored(path) || pluginsFolderHit(path, pluginsFolder)) {
      throw new DeleteRefusedError(
        `Blocked: "${root}" holds private or protected content (Ignored paths, vault metadata, or the plugins folder). Nothing was deleted.`,
      );
    }
  };
  const walkIndex = (folder: TFolder): void => {
    for (const child of folder.children) {
      check(child.path);
      if (child instanceof TFolder) walkIndex(child);
    }
  };
  const entry = app.vault.getAbstractFileByPath(root);
  if (entry instanceof TFolder) walkIndex(entry);

  const adapter = app.vault.adapter;
  if (typeof adapter?.stat !== "function" || (await adapter.stat(root))?.type !== "folder") return;
  const pending = [root];
  const visited = new Set<string>([root]);
  while (pending.length > 0) {
    const folder = pending.pop() as string;
    const listing = await adapter.list(folder).catch((error: unknown) => {
      throw new Error(`Cannot delete ${root}: unable to inspect it (${errorMessage(error)}). Nothing was deleted.`, { cause: error });
    });
    for (const child of [...listing.files, ...listing.folders]) check(trim(child));
    for (const child of listing.folders) {
      const clean = trim(child);
      if (!clean || visited.has(clean)) continue;
      visited.add(clean);
      pending.push(clean);
    }
  }
}

function trim(entry: string): string {
  return entry.split("/").filter(Boolean).join("/");
}

export type DeleteScope =
  | { kind: "file" }
  | { kind: "folder"; itemCount: number }
  | { kind: "error"; message: string };

/**
 * What a delete targets, for the approval preview: a folder's item count is
 * the union of the vault index and the disk tree, so hidden files and
 * unindexed dot-folders are counted. A failed inspection or listing returns
 * an error (fail closed) instead of an undercount.
 */
export async function inspectDeleteScope(app: App, path: string): Promise<DeleteScope> {
  const entry = findVaultEntry(app, path);
  const targetPath = entry?.path ?? path;
  let isFolder = entry instanceof TFolder;
  if (!entry) {
    const adapter = app.vault.adapter;
    if (typeof adapter?.stat === "function") {
      try {
        const stat = await adapter.stat(targetPath);
        if (!stat) return { kind: "file" };
        isFolder = stat.type === "folder";
      } catch (error) {
        return { kind: "error", message: errorMessage(error) };
      }
    } else if (typeof adapter?.list === "function") {
      try {
        await adapter.list(targetPath);
        isFolder = true;
      } catch (error) {
        // Without stat we cannot tell a folder from a file; a failed listing
        // must fail closed instead of showing an empty file diff.
        return { kind: "error", message: errorMessage(error) };
      }
    } else {
      return { kind: "error", message: "The folder cannot be listed." };
    }
  }
  if (!isFolder) return { kind: "file" };
  const items = new Set<string>();
  if (entry instanceof TFolder) {
    const walk = (folder: TFolder): void => {
      for (const child of folder.children) {
        items.add(trim(child.path));
        if (child instanceof TFolder) walk(child);
      }
    };
    walk(entry);
  }
  const adapter = app.vault.adapter;
  if (typeof adapter?.list !== "function") return { kind: "error", message: "The folder cannot be listed." };
  const pending = [targetPath];
  const visited = new Set<string>([targetPath]);
  while (pending.length > 0) {
    const folder = pending.pop() as string;
    let listing: { files?: unknown; folders?: unknown };
    try {
      listing = await adapter.list(folder);
    } catch (error) {
      return { kind: "error", message: errorMessage(error) };
    }
    if (!listing || !Array.isArray(listing.files) || !Array.isArray(listing.folders)) {
      return { kind: "error", message: `The folder ${folder} could not be listed.` };
    }
    const files = listing.files as unknown[];
    const folders = listing.folders as unknown[];
    for (const child of [...files, ...folders]) {
      if (typeof child !== "string") continue;
      const clean = trim(child);
      if (clean) items.add(clean);
    }
    for (const child of folders) {
      if (typeof child !== "string") continue;
      const clean = trim(child);
      if (clean && !visited.has(clean)) {
        visited.add(clean);
        pending.push(clean);
      }
    }
  }
  return { kind: "folder", itemCount: items.size };
}
