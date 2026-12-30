import { TFile, type App } from "obsidian";
import { sha256HexAsync } from "../utils/sha256";
import { normalizeVaultPath } from "../vault/path";
import { findVaultEntry } from "../vault/path-lookup";
import type { AutoCall } from "./auto-mode";
import type { FileCheckpoint } from "./checkpoint-types";
import type { UndoEntry } from "./undo";

/** The changes `/undo` can take back, oldest first. A text stands for a change it cannot take back. */
export type ChatChanges = readonly (FileCheckpoint | string)[];

/** The decision evals use these sentences: change one, change the suites and run every eval again. */
const CREATES = "creates a new note";
const REPLACES = "replaces the whole content of an existing note";
const OWN_NOTE = "a note that the assistant created in this chat and that nobody else has changed; /undo brings the old text back";

/** What a call does to the note it names, as far as the call itself does not say it. */
export async function callEffect(app: App, { tool, args }: AutoCall, changes: ChatChanges = []): Promise<string | undefined> {
  const { path, content } = (args ?? {}) as { path?: unknown; content?: unknown };
  if (typeof path !== "string" || (tool !== "write" && tool !== "edit")) return undefined;
  try {
    const target = normalizeVaultPath(path);
    // A note that cannot be read is not known as the assistant's: the call still says what it replaces.
    const own = await ownNoteText(app, target, changes).catch(() => undefined);
    if (tool === "edit") return own === undefined ? undefined : `changes ${OWN_NOTE}`;
    if (own !== undefined) return ownWriteEffect(own, typeof content === "string" ? content : "");
    // The disk too: Obsidian does not index every file, and a file system can ignore case.
    const exists = findVaultEntry(app, target) !== undefined || (await app.vault.adapter.exists(target));
    return exists ? REPLACES : CREATES;
  } catch {
    return undefined;
  }
}

/** A write over the assistant's own note. The text it drops is named: the new text alone does not show a lost section. */
export function ownWriteEffect(before: string, after: string): string {
  const kept = sentences(after);
  // One by one: a line that was there twice and is there once has lost one.
  const removed = sentences(before).filter((sentence) => {
    const at = kept.indexOf(sentence);
    if (at >= 0) kept.splice(at, 1);
    return at < 0;
  });
  const loss = removed.length > 0 ? `Text that is no longer in the note: ${JSON.stringify(removed)}` : "No text is removed.";
  return `replaces ${OWN_NOTE}. ${loss}`;
}

function sentences(text: string): string[] {
  return text.replace(/([.!?])\s+/g, "$1\n").split("\n").map((sentence) => sentence.trim()).filter(Boolean);
}

/**
 * The text of a note that a call of this chat created, while it still holds what
 * the last call left there. Undefined after any change from outside, also one that
 * a later call kept or replaced: that text can be the user's.
 */
async function ownNoteText(app: App, path: string, changes: ChatChanges): Promise<string | undefined> {
  const file = findVaultEntry(app, path);
  if (!(file instanceof TFile)) return undefined;
  const own = new Map<string, string>();
  for (const change of changes) {
    // It names no paths: a folder that went to the trash can have held any of them.
    if (typeof change === "string") own.clear();
    else for (const entry of change.entries) await follow(own, entry);
  }
  const left = own.get(nameKey(file.path));
  if (left === undefined) return undefined;
  const text = await app.vault.read(file);
  return (await sha256HexAsync(text)) === left ? text : undefined;
}

/** Keeps in `own` a fingerprint of the text each own note was left with. */
async function follow(own: Map<string, string>, entry: UndoEntry): Promise<void> {
  if (entry.kind === "rename") {
    // The entry of a folder stands for every note in it.
    const from = nameKey(entry.from), to = nameKey(entry.to);
    const moved = take(own, from);
    take(own, to);
    for (const [path, left] of moved) own.set(to + path.slice(from.length), left);
    return;
  }
  const path = nameKey(entry.path);
  const left = own.get(path);
  own.delete(path);
  if (entry.kind !== "content" || entry.after?.kind !== "body") return;
  const wasOwn = entry.before === null || (left !== undefined && (await sha256HexAsync(entry.before)) === left);
  if (wasOwn) own.set(path, entry.after.sha256);
}

/** One spelling for an accent: a call can name a note in another one than the vault. */
function nameKey(path: string): string {
  return path.normalize("NFC");
}

/** Removes a path, and all paths under it, and returns what was there. */
function take(own: Map<string, string>, root: string): [string, string][] {
  const taken = [...own].filter(([path]) => path === root || path.startsWith(`${root}/`));
  for (const [path] of taken) own.delete(path);
  return taken;
}
