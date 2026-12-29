import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { keepsStoppedChildProblem, transcriptChildRuns, type AgentProblem } from "../agent/agent-problems";
import { messageText } from "../agent/message-content";
import { parseSubagentReport, subagentRunKey } from "../agent/subagent-reports";
import { collectCompactedChildRuns } from "../agent/compaction";
import { addUsage } from "../agent/usage";
import { hasUsage, remainingUsage, sumSessionUsage } from "../agent/session-usage";
import { isCurrentPendingEntry, type PendingReportRecord } from "./pending-reports";
export { isCurrentPendingEntry };
import { rewoundHistory } from "./history-path";
import {
  buildSessionContext,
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

/** A Stop arrived before the compaction record was written: nothing changes. */
export class CompactionStoppedError extends Error {
  constructor() {
    super("Compaction stopped before it was saved.");
    this.name = "CompactionStoppedError";
  }
}

export interface RewriteMessagesOptions {
  /** Active session captured by the caller before preparing replacement messages. */
  expectedPath?: string | null;
  /** Generation captured with {@link ObsidianSessionManager.getActiveSessionGeneration}. */
  expectedGeneration?: number;
  /** Cut the branch before this history message; the replacement messages are ignored. */
  rewindTo?: number;
  /** A Stop before the write of a compaction record cancels it. */
  signal?: AbortSignal;
}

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
    const visited = new Set<string>();
    while (current !== null && skippedParents.has(current)) {
      // A damaged file can link skipped entries in a circle (SON-4).
      if (visited.has(current)) return null;
      visited.add(current);
      current = skippedParents.get(current) ?? null;
    }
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
  rewindTo?: number;
  pendingToKeep: (cleaned: AgentMessage[], preservedMessages: AgentMessage[]) => PendingReportRecord[];
}

export interface RewriteResult {
  rebuilt: SessionEntry[];
  parentId: string | null;
}

/** Build the rewritten entries for a rewind or compaction. */
export function buildRewrittenEntries(input: RewriteInput): RewriteResult {
  if (input.rewindTo !== undefined) return buildRewoundEntries(input, input.rewindTo);
  const { header, entries, leafId, context, lastCompaction, preserved, sessionName, tabLabel } = input;
  const preservedMessages = preserved.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  // A rewind must not lower the billed total: carry usage the kept messages no longer show (A03-M11).
  const previousUsage = sumSessionUsage(context.messages);
  const carriedOnHeader = headerRewoundUsage(header);
  if (carriedOnHeader) addUsage(previousUsage, carriedOnHeader);
  const cleaned = input.messages.map(stripRewoundUsage);
  // The rewrite also writes the compaction summary again when the kept messages lost it: its usage is not lost.
  const written = lastCompaction && !isCompactionSummary(cleaned[0]) ? [stripRewoundUsage(lastCompaction.summary), ...cleaned] : cleaned;
  const carried = remainingUsage(previousUsage, sumSessionUsage(written));
  if (hasUsage(carried) && cleaned.length > 0) cleaned[0] = withRewoundUsage(cleaned[0], carried);
  let nextHeader = header;
  if (carriedOnHeader || (hasUsage(carried) && cleaned.length === 0)) {
    nextHeader = withHeaderRewoundUsage(header, cleaned.length === 0 && hasUsage(carried) ? carried : undefined);
  }
  const pendingToKeep = input.pendingToKeep(cleaned, preservedMessages);
  const rebuilt: SessionEntry[] = [nextHeader];
  let parentId: string | null = null;
  const push = (entry: NonHeaderEntry): void => {
    rebuilt.push(entry);
    parentId = entry.id;
  };
  const sources = buildEntrySources(getSessionPath(entries, leafId));
  appendTranscript(rebuilt, push, () => parentId, cleaned, lastCompaction, preserved, sources);
  appendCarriedEntries(rebuilt, push, () => parentId, entries, cleaned, coveredChildRuns(context.messages), coveredChildRuns(cleaned));
  appendMetadata(rebuilt, push, () => parentId, context, sessionName, tabLabel, sources);
  appendPending(rebuilt, push, () => parentId, header.id, pendingToKeep);
  return { rebuilt, parentId };
}

/**
 * Rewind: keep the history entries before the cut exactly as they are (ids,
 * order, unknown fields), so no message is copied. The usage of what is cut off
 * moves to the header: the billed total never goes down (A03-M11).
 */
function buildRewoundEntries(input: RewriteInput, index: number): RewriteResult {
  const { header, entries, leafId, context, sessionName, tabLabel } = input;
  const path = getSessionPath(entries, leafId);
  const history = rewoundHistory(path, index).filter(
    (entry) => !((entry.type === "pending_report" || entry.type === "pending_report_done") && isCurrentPendingEntry(entry)),
  );
  const linked = history.map((entry, position): NonHeaderEntry => ({ ...entry, parentId: history[position - 1]?.id ?? null }));
  const messages = linked.length > 0 ? buildSessionContext([header, ...linked], linked.at(-1)?.id).messages : [];
  const previous = sumSessionUsage(context.messages);
  const carriedBefore = headerRewoundUsage(header);
  if (carriedBefore) addUsage(previous, carriedBefore);
  const carried = remainingUsage(previous, sumSessionUsage(messages));
  const rebuilt: SessionEntry[] = [withHeaderRewoundUsage(header, carried)];
  let parentId: string | null = null;
  const push = (entry: NonHeaderEntry): void => {
    rebuilt.push(entry);
    parentId = entry.id;
  };
  for (const entry of linked) push(entry);
  appendCarriedEntries(rebuilt, push, () => parentId, entries, messages, coveredChildRuns(context.messages), coveredChildRuns(messages), markRewound);
  appendMetadata(rebuilt, push, () => parentId, context, sessionName, tabLabel, buildEntrySources(path));
  const preservedMessages = linked.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  appendPending(rebuilt, push, () => parentId, header.id, input.pendingToKeep(messages, preservedMessages));
  return { rebuilt, parentId };
}

/** Compaction and approval audit records of cut turns stay for billing/audit, but no longer count as active transcript state. */
function markRewound(entry: NonHeaderEntry): NonHeaderEntry {
  return entry.type === "action_audit" && (entry.event.category === "compaction" || entry.event.category === "approval")
    ? { ...entry, rewound: true }
    : entry;
}

function appendPending(
  rebuilt: SessionEntry[],
  push: (entry: NonHeaderEntry) => void,
  parentId: () => string | null,
  sessionId: string,
  records: readonly PendingReportRecord[],
): void {
  for (const record of records) {
    push({
      type: "pending_report",
      id: createEntryId(rebuilt),
      parentId: parentId(),
      timestamp: new Date().toISOString(),
      sessionId,
      message: record.message,
    });
  }
}

function headerRewoundUsage(header: SessionHeaderEntry): ReturnType<typeof sumSessionUsage> | undefined {
  const value = (header as { rewoundUsage?: unknown }).rewoundUsage;
  return value && typeof value === "object" ? (value as ReturnType<typeof sumSessionUsage>) : undefined;
}

function withHeaderRewoundUsage(header: SessionHeaderEntry, usage: ReturnType<typeof sumSessionUsage> | undefined): SessionHeaderEntry {
  const copy = { ...header } as Record<string, unknown>;
  if (usage && hasUsage(usage)) copy.rewoundUsage = usage;
  else delete copy.rewoundUsage;
  return copy as unknown as SessionHeaderEntry;
}

interface EntrySources {
  oldByType(type: SessionEntry["type"]): SessionEntry | undefined;
  matchOldMessage(message: AgentMessage): MessageSessionEntry | undefined;
}

function buildEntrySources(oldPath: SessionEntry[]): EntrySources {
  const oldByType = (type: SessionEntry["type"]): SessionEntry | undefined => {
    for (let index = oldPath.length - 1; index >= 0; index -= 1) {
      if (oldPath[index]?.type === type) return oldPath[index];
    }
    return undefined;
  };
  const usedOldMessages = new Set<MessageSessionEntry>();
  const oldByMessage = new Map<AgentMessage, MessageSessionEntry>();
  const oldByJson = new Map<string, MessageSessionEntry[]>();
  const keyOf = (message: AgentMessage): string => JSON.stringify(stripRewoundUsage(message));
  for (const entry of oldPath) {
    if (entry.type !== "message") continue;
    oldByMessage.set(entry.message, entry);
    const key = keyOf(entry.message);
    oldByJson.set(key, [...(oldByJson.get(key) ?? []), entry]);
  }
  const matchOldMessage = (message: AgentMessage): MessageSessionEntry | undefined => {
    const identical = oldByMessage.get(message);
    const candidate = identical && !usedOldMessages.has(identical)
      ? identical
      : (oldByJson.get(keyOf(message)) ?? []).find((entry) => !usedOldMessages.has(entry));
    if (candidate) usedOldMessages.add(candidate);
    return candidate;
  };
  return { oldByType, matchOldMessage };
}

function messageEntry(
  message: AgentMessage,
  parentId: string | null,
  rebuilt: SessionEntry[],
  sources: EntrySources,
): MessageSessionEntry {
  const entry: MessageSessionEntry = {
    type: "message",
    id: createEntryId(rebuilt),
    parentId,
    timestamp: new Date().toISOString(),
    message,
  };
  const source = sources.matchOldMessage(message);
  if (source) inheritUnknownFields(entry, source, ["type", "id", "parentId", "timestamp", "message"]);
  return entry;
}

function withInherited<T extends NonHeaderEntry>(
  entry: T,
  type: SessionEntry["type"],
  known: string[],
  sources: EntrySources,
): T {
  const source = sources.oldByType(type);
  if (source) inheritUnknownFields(entry, source, known);
  return entry;
}

function appendTranscript(
  rebuilt: SessionEntry[],
  push: (entry: NonHeaderEntry) => void,
  parentId: () => string | null,
  cleaned: AgentMessage[],
  lastCompaction: CompactionSessionEntry | undefined,
  preserved: NonHeaderEntry[],
  sources: EntrySources,
): void {
  if (!lastCompaction) {
    for (const message of cleaned) push(messageEntry(message, parentId(), rebuilt, sources));
    return;
  }
  for (const entry of preserved) push(entry);
  const summary = isCompactionSummary(cleaned[0]) ? cleaned[0] : stripRewoundUsage(lastCompaction.summary);
  const kept = isCompactionSummary(cleaned[0]) ? cleaned.slice(1) : cleaned;
  const nextCompaction: CompactionSessionEntry = withInherited({
    type: "compaction",
    id: createEntryId(rebuilt),
    parentId: lastCompaction.id,
    timestamp: new Date().toISOString(),
    summary,
    firstKeptEntryId: lastCompaction.id,
  }, "compaction", ["type", "id", "parentId", "timestamp", "summary", "firstKeptEntryId"], sources);
  push(nextCompaction);
  let firstKeptEntryId = lastCompaction.id;
  for (const message of kept) {
    const entry = messageEntry(message, parentId(), rebuilt, sources);
    if (firstKeptEntryId === lastCompaction.id) firstKeptEntryId = entry.id;
    push(entry);
  }
  nextCompaction.firstKeptEntryId = firstKeptEntryId;
}

function appendCarriedEntries(
  rebuilt: SessionEntry[],
  push: (entry: NonHeaderEntry) => void,
  parentId: () => string | null,
  entries: SessionEntry[],
  cleaned: AgentMessage[],
  coveredBefore: Set<string>,
  coveredAfter: Set<string>,
  mark: (entry: NonHeaderEntry) => NonHeaderEntry = (entry) => entry,
): void {
  const preservedIds = new Set(rebuilt.map((entry) => entry.id));
  const runs = transcriptChildRuns(cleaned);
  for (const entry of entries) {
    if (REBUILT_ENTRY_TYPES.has(entry.type) || preservedIds.has(entry.id)) continue;
    if ((entry.type === "pending_report" || entry.type === "pending_report_done") && isCurrentPendingEntry(entry)) continue;
    if (entry.type === "agent_problem" && !keepsStoppedChildProblem(entry.problem as AgentProblem, runs)) continue;
    if (entry.type === "subagent_usage") {
      const key = subagentRunKey(entry.toolCallId, entry.childId);
      // The dropped report's usage moved into rewoundUsage; keep the bare call record only for hard-kill runs.
      if (coveredBefore.has(key) && !coveredAfter.has(key)) continue;
    }
    push({ ...mark(entry as NonHeaderEntry), id: createEntryId(rebuilt), parentId: parentId() });
  }
}

function coveredChildRuns(messages: AgentMessage[]): Set<string> {
  const covered = new Set<string>();
  for (const message of messages) {
    const report = message.role === "user" ? parseSubagentReport(messageText(message)) : null;
    if (report) covered.add(subagentRunKey(report.toolCallId, report.childId));
  }
  for (const run of collectCompactedChildRuns(messages)) covered.add(subagentRunKey(run.toolCallId, run.childId));
  return covered;
}

function appendMetadata(
  rebuilt: SessionEntry[],
  push: (entry: NonHeaderEntry) => void,
  parentId: () => string | null,
  context: SessionContext,
  sessionName: string | undefined,
  tabLabel: string | undefined,
  sources: EntrySources,
): void {
  const base = () => ({ id: createEntryId(rebuilt), parentId: parentId(), timestamp: new Date().toISOString() });
  // Copy a model or an effort only when the branch stored one: a reply-only chat keeps following its replies.
  if (context.model && sources.oldByType("model_change")) {
    push(withInherited({ type: "model_change", ...base(), ...context.model }, "model_change", ["type", "id", "parentId", "timestamp", "provider", "modelId", "profile"], sources));
  }
  if (sources.oldByType("thinking_level_change")) push(withInherited({ type: "thinking_level_change", ...base(), thinkingLevel: context.thinkingLevel }, "thinking_level_change", ["type", "id", "parentId", "timestamp", "thinkingLevel"], sources));
  if (sessionName) push(withInherited({ type: "session_info", ...base(), name: sessionName }, "session_info", ["type", "id", "parentId", "timestamp", "name"], sources));
  if (tabLabel) push(withInherited({ type: "tab_label", ...base(), label: tabLabel }, "tab_label", ["type", "id", "parentId", "timestamp", "label"], sources));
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
