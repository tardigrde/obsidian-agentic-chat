import { buildSessionContext, getContextMessageEntryIds, type MessageSessionEntry, type SessionEntry } from "./jsonl";

/**
 * The entry behind position `index` of the live (healed) context. A healed
 * context holds synthetic results for dangling tool calls that have no entry,
 * so a plain index into the entry ids is off by one after them (RW-1).
 */
export function liveEntryIdAt(entries: SessionEntry[], leafId: string | null, index: number): string | undefined {
  const live = buildSessionContext(entries, leafId).messages;
  const ids = getContextMessageEntryIds(entries, leafId);
  const messageOf = (id: string | null | undefined) =>
    id === null ? null : entries.find((entry): entry is MessageSessionEntry => entry.type === "message" && entry.id === id)?.message;
  let source = 0;
  for (let at = 0; at < index; at++) {
    const message = messageOf(ids[source]);
    if (message === null || message === live[at]) source++;
  }
  return messageOf(ids[source]) === live[index] ? (ids[source] ?? undefined) : undefined;
}
