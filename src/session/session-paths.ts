import type { App, Plugin } from "obsidian";

/** Marker in a session file name while a rewrite's temp file is being staged. */
export const SESSION_TEMP_MARKER = ".tmp.";
export const SESSION_BACKUP_SUFFIX = ".bak";

export function getPluginSessionDir(app: App, plugin: Plugin): string {
  const pluginDir = plugin.manifest.dir ?? `${app.vault.configDir}/plugins/${plugin.manifest.id}`;
  return `${pluginDir}/sessions`;
}

export function sessionFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function isSessionTempPath(path: string): boolean {
  return sessionFileName(path).includes(`.jsonl${SESSION_TEMP_MARKER}`);
}

export function isSessionBackupPath(path: string): boolean {
  return sessionFileName(path).endsWith(`.jsonl${SESSION_BACKUP_SUFFIX}`);
}

export function isSessionFilePath(path: string): boolean {
  return sessionFileName(path).endsWith(".jsonl") && !isSessionTempPath(path);
}
