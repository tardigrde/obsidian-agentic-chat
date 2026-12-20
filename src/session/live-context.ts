import {
  buildSessionContext,
  getContextMessageEntryIds,
  getLastCompactionEntry,
  type MessageSessionEntry,
  type SessionEntry,
} from "./jsonl";

/**
 * The entry behind position `index` of the live (healed) context. The live
 * context differs from the entry ids in two ways: it holds synthetic results
 * for dangling tool calls that have no entry (RW-1), and a compaction with no
 * readable summary has an id slot but no message. So align by message, never
 * by position.
 */
export function liveEntryIdAt(entries: SessionEntry[], leafId: string | null, index: number): string | undefined {
  const live = buildSessionContext(entries, leafId).messages;
  const byId = new Map(
    entries.filter((entry): entry is MessageSessionEntry => entry.type === "message").map((entry) => [entry.id, entry.message]),
  );
  const summary = getLastCompactionEntry(entries, leafId)?.summary;
  const aligned: Array<string | undefined> = [];
  for (const id of getContextMessageEntryIds(entries, leafId)) {
    const message = id === null ? summary : byId.get(id);
    if (!message) continue;
    // Synthetic results sit before the next real message: they have no entry.
    while (aligned.length < live.length && live[aligned.length] !== message) aligned.push(undefined);
    aligned.push(id ?? undefined);
  }
  return aligned[index];
}
