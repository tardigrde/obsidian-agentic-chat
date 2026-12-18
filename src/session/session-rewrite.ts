import { isCurrentPendingEntry } from "./pending-reports";
export { isCurrentPendingEntry };
import {
  getSessionPath,
  type CompactionSessionEntry,
  type SessionEntry,
  type SessionHeaderEntry,
} from "./jsonl";

type NonHeaderEntry = Exclude<SessionEntry, SessionHeaderEntry>;

/**
 * The compaction-preserved prefix of a transcript rewrite: pending-report
 * queue entries are skipped, later entries are re-linked across them, and the
 * prefix stops after `lastCompaction`.
 */
export function preservedPrefix(
  entries: SessionEntry[],
  leafId: string | null,
  lastCompaction: CompactionSessionEntry,
): NonHeaderEntry[] {
  const skippedParents = new Map<string, string | null>();
  const relinkParent = (parent: string | null): string | null => {
    let current = parent;
    while (current !== null && skippedParents.has(current)) current = skippedParents.get(current) ?? null;
    return current;
  };
  const kept: NonHeaderEntry[] = [];
  for (const entry of getSessionPath(entries, leafId)) {
    if ((entry.type === "pending_report" || entry.type === "pending_report_done") && isCurrentPendingEntry(entry)) {
      skippedParents.set(entry.id, entry.parentId);
      continue;
    }
    kept.push({ ...entry, parentId: relinkParent(entry.parentId) });
    if (entry.id === lastCompaction.id) break;
  }
  return kept;
}
