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
    const own = await ownNoteText(app, target, changes);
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
  const kept = new Set(sentences(after));
  const removed = sentences(before).filter((sentence) => !kept.has(sentence));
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
    if (typeof change === "string") continue;
    for (const entry of change.entries) await follow(own, entry);
  }
  const left = own.get(file.path);
  if (left === undefined) return undefined;
  const text = await app.vault.cachedRead(file);
  return (await sha256HexAsync(text)) === left ? text : undefined;
}

/** Keeps in `own` a fingerprint of the text each own note was left with. */
async function follow(own: Map<string, string>, entry: UndoEntry): Promise<void> {
  if (entry.kind === "rename") {
    const moved = own.get(entry.from);
    own.delete(entry.from);
    own.delete(entry.to);
    if (moved !== undefined) own.set(entry.to, moved);
    return;
  }
  const left = own.get(entry.path);
  own.delete(entry.path);
  if (entry.kind !== "content" || entry.after?.kind !== "body") return;
  const wasOwn = entry.before === null || (left !== undefined && (await sha256HexAsync(entry.before)) === left);
  if (wasOwn) own.set(entry.path, entry.after.sha256);
}
