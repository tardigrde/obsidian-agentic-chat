import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { messageText } from "../agent/message-content";
import type { CompactionSessionEntry, SessionEntry, SessionHeaderEntry } from "./jsonl";

export type PathEntry = Exclude<SessionEntry, SessionHeaderEntry>;

/**
 * The active branch as the chat history reads it. A rewrite made by 1.5.0-rc.1 or
 * older put a second compaction record right after the first and copied the kept
 * messages behind it. Those originals are superseded, or the kept turns show
 * twice. An old rewind (the same summary again) also removed turns, so all
 * originals the first record kept go. Else only the copied originals go: two
 * records can also sit together when an audit record was not written.
 */
export function historyEntries(path: readonly PathEntry[]): PathEntry[] {
  const superseded = new Set<PathEntry>();
  path.forEach((entry, position) => {
    const next = path[position + 1];
    if (entry.type !== "compaction" || next?.type !== "compaction") return;
    // An old copy of the record points at a copy, at the first record, or at nothing; a later pass of today points at an earlier original.
    const target = path.findIndex((other) => other.id === next.firstKeptEntryId);
    const rewind = messageText(entry.summary) === messageText(next.summary) && !(target >= 0 && target < position);
    if (rewind) superseded.add(entry);
    const kept = path.findIndex((other) => other.id === entry.firstKeptEntryId);
    if (kept < 0) return;
    const copies = new Set(historyMessages(path.slice(position + 2)).map(copyKey));
    for (const other of path.slice(kept, position)) {
      if (other.type === "message" && (rewind || copies.has(copyKey(other.message)))) superseded.add(other);
    }
  });
  return path.filter((entry) => !superseded.has(entry));
}

/** A copied message has a new entry id, so it is known by what it holds. */
function copyKey(message: AgentMessage): string {
  return `${message.role}|${(message as { timestamp?: number }).timestamp}|${messageText(message)}`;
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
    const later = history.slice(position + 1);
    const next = later.findIndex((other) => other.type === "compaction");
    // Its own result line only: the write is best effort, and a later pass has its own audits.
    const result = later
      .slice(0, next < 0 ? later.length : next)
      .find((other) => other.type === "action_audit" && other.event.category === "compaction" && other.event.action === "end" && other.event.status === "compacted");
    return result ? [...kept, entry, result] : [...kept, entry];
  }
  return kept;
}
