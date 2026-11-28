import { TFolder, type App } from "obsidian";
import { errorMessage } from "../utils/errors";
import type { IgnoreMatcher } from "./ignore";
import { pluginsFolderHit } from "./path";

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
  while (pending.length > 0) {
    const folder = pending.pop() as string;
    const listing = await adapter.list(folder).catch((error: unknown) => {
      throw new Error(`Cannot delete ${root}: unable to inspect it (${errorMessage(error)}). Nothing was deleted.`, { cause: error });
    });
    for (const child of [...listing.files, ...listing.folders]) check(trim(child));
    pending.push(...listing.folders.map(trim));
  }
}

function trim(entry: string): string {
  return entry.split("/").filter(Boolean).join("/");
}
