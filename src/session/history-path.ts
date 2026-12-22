import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CompactionSessionEntry, SessionEntry, SessionHeaderEntry } from "./jsonl";

export type PathEntry = Exclude<SessionEntry, SessionHeaderEntry>;

/**
 * The active branch as the chat history reads it. A rewind made by 1.5.0-rc.1 or
 * older wrote a second compaction record right after the first and copied the
 * kept messages behind it. The first record and the originals are superseded:
 * without this filter the kept turns show twice, and removed turns come back.
 */
export function historyEntries(path: readonly PathEntry[]): PathEntry[] {
  const superseded = new Set<PathEntry>();
  path.forEach((entry, position) => {
    if (entry.type !== "compaction" || path[position + 1]?.type !== "compaction") return;
    superseded.add(entry);
    const kept = path.findIndex((other) => other.id === entry.firstKeptEntryId);
    if (kept < 0) return;
    for (const other of path.slice(kept, position)) if (other.type === "message") superseded.add(other);
  });
  return path.filter((entry) => !superseded.has(entry));
}

export function historyMessages(history: readonly PathEntry[]): AgentMessage[] {
  return history.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

/** How many history messages the summary of the compaction at `position` covers. */
export function summarizedCount(history: readonly PathEntry[], position: number): number {
  const compaction = history[position] as CompactionSessionEntry;
  const kept = history.findIndex((entry, index) => index < position && entry.id === compaction.firstKeptEntryId);
  return historyMessages(history.slice(0, kept < 0 ? position : kept)).length;
}

/**
 * The entries that stay when the conversation rewinds to just before history
 * message `index`: everything before it, unchanged. A compaction that ran later
 * stays too when its summary covers only messages before the cut, with the audit
 * record that carries its result line.
 */
export function rewoundHistory(path: readonly PathEntry[], index: number): PathEntry[] {
  const history = historyEntries(path);
  const messageAt = history.flatMap((entry, position) => (entry.type === "message" ? [position] : []));
  const keep = Math.max(0, index);
  const cut = messageAt[keep] ?? history.length;
  const kept = history.slice(0, cut);
  for (let position = history.length - 1; position >= cut; position -= 1) {
    const entry = history[position];
    if (entry?.type !== "compaction" || summarizedCount(history, position) > keep) continue;
    const result = history
      .slice(position + 1)
      .find((other) => other.type === "action_audit" && other.event.category === "compaction" && other.event.action === "end");
    return result ? [...kept, entry, result] : [...kept, entry];
  }
  return kept;
}
