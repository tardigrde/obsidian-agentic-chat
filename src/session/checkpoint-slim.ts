import type { FileCheckpoint } from "../agent/checkpoint-types";
import type { UndoEntry } from "../agent/undo";

/**
 * Drop the full `before` body from every entry after the first checkpoint for a
 * given path, keeping only `beforeSummary` (hash + length). The in-memory
 * `FileCheckpoint` is left untouched so `/undo` still has the full body; only
 * the JSONL serialization is slimmed. The cast on the slimmed entry is local:
 * the on-disk type has an optional `before` for the same reason (slimmed log
 * entries omit the body) but the in-memory `UndoEntry` keeps it required.
 */
export function slimCheckpoint(
  checkpoint: FileCheckpoint,
  fullCheckpointPaths: Set<string>,
): FileCheckpoint {
  const slimmedEntries = [...checkpoint.entries];
  let mutated = false;
  for (let i = 0; i < slimmedEntries.length; i++) {
    const entry = slimmedEntries[i];
    if (!entry) continue;
    if (entry.kind === "rename" && entry.links) {
      // Undo does not survive a reload, so the texts of the linked notes stay in memory.
      slimmedEntries[i] = { kind: "rename", from: entry.from, to: entry.to };
      mutated = true;
    }
    if (entry.kind === "rename" || entry.kind === "delete_folder" || entry.kind === "download") continue;
    if (fullCheckpointPaths.has(entry.path) && entry.before !== undefined && entry.before !== null) {
      const { before: _before, ...rest } = entry;
      slimmedEntries[i] = rest as UndoEntry;
      mutated = true;
      continue;
    }
    // A create has no body: the next entry of this path still carries the first one.
    if (typeof entry.before === "string") fullCheckpointPaths.add(entry.path);
  }
  if (!mutated) return checkpoint;
  return { ...checkpoint, entries: slimmedEntries };
}
