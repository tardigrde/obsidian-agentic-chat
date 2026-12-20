import { TFolder, type App } from "obsidian";

/** The folder at `path` in the vault tree, or null. */
export function folderEntry(app: App, path: string): TFolder | null {
  const entry = app.vault.getAbstractFileByPath(path);
  return entry instanceof TFolder ? entry : null;
}

/** Trim `keep`-rejected characters from both edges (regex-free, linear). */
function trimEdges(input: string, keep: (char: string) => boolean): string {
  let start = 0;
  let end = input.length;
  while (start < end && !keep(input[start] ?? "")) start += 1;
  while (end > start && !keep(input[end - 1] ?? "")) end -= 1;
  return input.slice(start, end);
}

/**
 * Immediate subdirectories of the plugins folder. The vault file tree is the
 * fast path, but its `children` can be stale (brand-new dot folders, external
 * sync the watcher has not indexed yet), so adapter-discovered directories
 * are merged in deterministically. Missing folder is valid absence (§6.2).
 * `.importing-*` stage folders from in-flight or crashed installs are never
 * treated as real packages.
 */
export async function listPluginDirectories(app: App, folder: string): Promise<string[]> {
  const root = folderEntry(app, folder);
  const dirs = new Set<string>();
  if (root) {
    for (const child of root.children ?? []) {
      if (child instanceof TFolder && !isImportStageDir(child.name)) dirs.add(child.path);
    }
  }
  try {
    const listing = await app.vault.adapter.list(folder);
    for (const entry of listing?.folders ?? []) {
      const normalized = trimEdges(entry, (char) => char !== "/");
      const dirName = normalized.split("/").pop() ?? normalized;
      if (normalized && !isImportStageDir(dirName)) dirs.add(normalized);
    }
  } catch {
    // Adapter unavailable or folder absent; tree results (if any) still stand.
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

/** True for `.importing-*` install stage/backup folders. */
export function isImportStageDir(dirName: string): boolean {
  return dirName.startsWith(".importing-");
}
