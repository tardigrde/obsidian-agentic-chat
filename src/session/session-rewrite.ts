import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { keepsStoppedChildProblem, transcriptChildRuns, type AgentProblem } from "../agent/agent-problems";
import { hasUsage, remainingUsage, sumSessionUsage } from "../agent/session-usage";
import { isCurrentPendingEntry, type PendingReportRecord } from "./pending-reports";
export { isCurrentPendingEntry };
import {
  createEntryId,
  getSessionPath,
  isCompactionSummary,
  type CompactionSessionEntry,
  type MessageSessionEntry,
  type SessionContext,
  type SessionEntry,
  type SessionHeaderEntry,
} from "./jsonl";
import { REBUILT_ENTRY_TYPES } from "./session-entry-kinds";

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

export interface RewriteInput {
  header: SessionHeaderEntry;
  entries: SessionEntry[];
  leafId: string | null;
  context: SessionContext;
  lastCompaction: CompactionSessionEntry | undefined;
  preserved: NonHeaderEntry[];
  sessionName: string | undefined;
  tabLabel: string | undefined;
  messages: AgentMessage[];
  pendingToKeep: (cleaned: AgentMessage[], preservedMessages: AgentMessage[]) => PendingReportRecord[];
}

export interface RewriteResult {
  rebuilt: SessionEntry[];
  parentId: string | null;
}

/** Build the rewritten entries for a rewind or compaction. */
export function buildRewrittenEntries(input: RewriteInput): RewriteResult {
  const { header, entries, leafId, context, lastCompaction, preserved, sessionName, tabLabel } = input;
  const preservedMessages = preserved.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));

  // A rewind must not lower the billed total: carry any usage the kept
  // messages no longer show on the first kept message (A03-M11).
  const cleaned = input.messages.map(stripRewoundUsage);
  const previousUsage = sumSessionUsage(context.messages);
  const newUsage = sumSessionUsage(cleaned);
  const carried = remainingUsage(previousUsage, newUsage);
  if (hasUsage(carried) && cleaned.length > 0) cleaned[0] = withRewoundUsage(cleaned[0], carried);

  const pendingToKeep = input.pendingToKeep(cleaned, preservedMessages);
  const rebuilt: SessionEntry[] = [header];
  let parentId: string | null = null;
  const push = (entry: NonHeaderEntry): void => {
    rebuilt.push(entry);
    parentId = entry.id;
  };
  const oldPath = getSessionPath(entries, leafId);
  const oldByType = (type: SessionEntry["type"]): SessionEntry | undefined => {
    for (let index = oldPath.length - 1; index >= 0; index -= 1) {
      if (oldPath[index]?.type === type) return oldPath[index];
    }
    return undefined;
  };
  const usedOldMessages = new Set<MessageSessionEntry>();
  const oldByMessage = new Map<AgentMessage, MessageSessionEntry>();
  const oldByJson = new Map<string, MessageSessionEntry[]>();
  const keyOf = (message: AgentMessage): string => JSON.stringify(message);
  for (const entry of oldPath) {
    if (entry.type !== "message") continue;
    oldByMessage.set(entry.message, entry);
    const key = keyOf(entry.message);
    const list = oldByJson.get(key) ?? [];
    list.push(entry);
    oldByJson.set(key, list);
  }
  const matchOldMessage = (message: AgentMessage): MessageSessionEntry | undefined => {
    const identical = oldByMessage.get(message);
    if (identical && !usedOldMessages.has(identical)) {
      usedOldMessages.add(identical);
      return identical;
    }
    for (const candidate of oldByJson.get(keyOf(message)) ?? []) {
      if (!usedOldMessages.has(candidate)) {
        usedOldMessages.add(candidate);
        return candidate;
      }
    }
    return undefined;
  };
  const messageEntry = (message: AgentMessage, parent: string | null): MessageSessionEntry => {
    const entry: MessageSessionEntry = {
      type: "message",
      id: createEntryId(rebuilt),
      parentId: parent,
      timestamp: new Date().toISOString(),
      message,
    };
    const source = matchOldMessage(message);
    if (source) inheritUnknownFields(entry, source, ["type", "id", "parentId", "timestamp", "message"]);
    return entry;
  };
  const withInherited = <T extends NonHeaderEntry>(entry: T, type: SessionEntry["type"], known: string[]): T => {
    const source = oldByType(type);
    if (source) inheritUnknownFields(entry, source, known);
    return entry;
  };

  if (lastCompaction) {
    for (const entry of preserved) push(entry);
    const summary = isCompactionSummary(cleaned[0]) ? cleaned[0] : stripRewoundUsage(lastCompaction.summary);
    const kept = isCompactionSummary(cleaned[0]) ? cleaned.slice(1) : cleaned;
    const nextCompaction: CompactionSessionEntry = withInherited(
      {
        type: "compaction",
        id: createEntryId(rebuilt),
        parentId: lastCompaction.id,
        timestamp: new Date().toISOString(),
        summary,
        firstKeptEntryId: lastCompaction.id,
      },
      "compaction",
      ["type", "id", "parentId", "timestamp", "summary", "firstKeptEntryId"],
    );
    push(nextCompaction);
    let firstKeptEntryId = lastCompaction.id;
    for (const message of kept) {
      const entry = messageEntry(message, parentId);
      if (firstKeptEntryId === lastCompaction.id) firstKeptEntryId = entry.id;
      push(entry);
    }
    nextCompaction.firstKeptEntryId = firstKeptEntryId;
  } else {
    for (const message of cleaned) push(messageEntry(message, parentId));
  }

  const preservedIds = new Set(rebuilt.map((entry) => entry.id));
  for (const entry of entries) {
    if (REBUILT_ENTRY_TYPES.has(entry.type) || preservedIds.has(entry.id)) continue;
    if ((entry.type === "pending_report" || entry.type === "pending_report_done") && isCurrentPendingEntry(entry)) continue;
    if (entry.type === "agent_problem" && !keepsStoppedChildProblem(entry.problem as AgentProblem, transcriptChildRuns(cleaned))) continue;
    push({ ...(entry as NonHeaderEntry), id: createEntryId(rebuilt), parentId });
  }
  if (context.model) {
    push(withInherited({
      type: "model_change",
      id: createEntryId(rebuilt),
      parentId,
      timestamp: new Date().toISOString(),
      provider: context.model.provider,
      modelId: context.model.modelId,
    }, "model_change", ["type", "id", "parentId", "timestamp", "provider", "modelId"]));
  }
  push(withInherited({
    type: "thinking_level_change",
    id: createEntryId(rebuilt),
    parentId,
    timestamp: new Date().toISOString(),
    thinkingLevel: context.thinkingLevel,
  }, "thinking_level_change", ["type", "id", "parentId", "timestamp", "thinkingLevel"]));
  if (sessionName) {
    push(withInherited({
      type: "session_info",
      id: createEntryId(rebuilt),
      parentId,
      timestamp: new Date().toISOString(),
      name: sessionName,
    }, "session_info", ["type", "id", "parentId", "timestamp", "name"]));
  }
  if (tabLabel) {
    push(withInherited({
      type: "tab_label",
      id: createEntryId(rebuilt),
      parentId,
      timestamp: new Date().toISOString(),
      label: tabLabel,
    }, "tab_label", ["type", "id", "parentId", "timestamp", "label"]));
  }
  for (const record of pendingToKeep) {
    push({
      type: "pending_report",
      id: createEntryId(rebuilt),
      parentId,
      timestamp: new Date().toISOString(),
      sessionId: header.id,
      message: record.message,
    });
  }
  return { rebuilt, parentId };
}

function stripRewoundUsage(message: AgentMessage): AgentMessage {
  if (!Object.prototype.hasOwnProperty.call(message, "rewoundUsage")) return message;
  const copy = { ...(message as Record<string, unknown>) } as AgentMessage;
  delete (copy as Record<string, unknown>).rewoundUsage;
  return copy;
}

function withRewoundUsage(message: AgentMessage, usage: unknown): AgentMessage {
  return { ...(message as Record<string, unknown>), rewoundUsage: usage } as unknown as AgentMessage;
}

function inheritUnknownFields(target: object, source: unknown, known: readonly string[]): void {
  if (!source || typeof source !== "object") return;
  const knownSet = new Set(known);
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (knownSet.has(key)) continue;
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  }
}
