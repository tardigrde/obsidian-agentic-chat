import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { formatCompactionSummary, formatUsd, isSummaryMessage } from "../agent/compaction";
import type { ActionAuditCompactionEvent } from "../agent/action-audit-types";
import { messageText } from "../agent/message-content";
import { getSessionPath, type CompactionSessionEntry, type SessionEntry } from "./jsonl";

/** A skipped or stopped compaction that stays in the chat as a saved card. */
export type ChatCompactionNoticeReason = "no_gain" | "summary_failed" | "summary_empty" | "aborted";

export interface ChatTranscriptMessageItem {
  kind: "message";
  message: AgentMessage;
  /** Index in the full branch history (what edit/retry actions address). */
  index: number;
}

export interface ChatTranscriptCompactionCard {
  kind: "compaction";
  id: string;
  summary: string;
  result?: string;
}

export interface ChatTranscriptNoticeCard {
  kind: "notice";
  id: string;
  reason: ChatCompactionNoticeReason;
  text: string;
}

export type ChatTranscriptItem =
  | ChatTranscriptMessageItem
  | ChatTranscriptCompactionCard
  | ChatTranscriptNoticeCard;

export interface ChatTranscript {
  items: ChatTranscriptItem[];
  /** Every message on the active branch, before and after any compaction. */
  messages: AgentMessage[];
  /** Index in messages before which the latest compaction's cut line belongs. */
  contextStartIndex?: number;
}

const NOTICE_REASONS = new Set<ChatCompactionNoticeReason>(["no_gain", "summary_failed", "summary_empty"]);

function noticeReason(event: ActionAuditCompactionEvent): ChatCompactionNoticeReason | undefined {
  const reason = event.reason as ChatCompactionNoticeReason | undefined;
  if (!reason) return undefined;
  if (NOTICE_REASONS.has(reason)) return reason;
  // Automatic compaction Stop stays quiet inside a turn; a manual Stop leaves a card.
  if (reason === "aborted" && event.trigger === "manual") return reason;
  return undefined;
}

function formatTokens(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function stripNothingCompacted(message: string | undefined): string {
  const text = (message ?? "").trim().replace(/^Nothing compacted\.\s*/i, "");
  return text || "Compaction failed.";
}

function noGainSizes(event: ActionAuditCompactionEvent): string {
  const saved = /\((\d+) → (\d+) estimated tokens\)/.exec(event.message ?? "");
  const before = event.estimatedTokens ?? (saved ? Number(saved[1]) : undefined);
  const after = event.conversationAfterTokens ?? (saved ? Number(saved[2]) : undefined);
  if (typeof before !== "number" || typeof after !== "number") return "";
  return ` (${formatTokens(before)} → ${formatTokens(after)} estimated tokens)`;
}

function noticeText(event: ActionAuditCompactionEvent): string {
  const cost = formatUsd(event.costUsd ?? 0);
  const reason = event.reason as ChatCompactionNoticeReason | undefined;
  if (reason === "aborted") return `Compaction stopped. Nothing changed. Cost ${cost}.`;
  if (reason === "no_gain") {
    return `Compaction skipped. The summary is not smaller than the conversation it would replace${noGainSizes(event)}. Try cost ${cost}.`;
  }
  const why = stripNothingCompacted(event.message);
  const sentence = why.endsWith(".") ? why : `${why}.`;
  return `Compaction skipped. ${sentence} Try cost ${cost}.`;
}

function compactionResult(event: ActionAuditCompactionEvent): string {
  if (typeof event.estimatedTokens !== "number" || typeof event.conversationAfterTokens !== "number") {
    return "Compacted.";
  }
  return formatCompactionSummary({
    conversationBeforeTokens: event.estimatedTokens,
    conversationAfterTokens: event.conversationAfterTokens,
    overheadTokens: event.overheadTokens ?? 0,
    contextWindow: event.contextWindow,
  });
}

function messageCountBefore(path: readonly SessionEntry[], position: number): number {
  let count = 0;
  for (let index = 0; index < position && index < path.length; index += 1) {
    if (path[index]?.type === "message") count += 1;
  }
  return count;
}

interface WalkState {
  items: ChatTranscriptItem[];
  messageIndex: number;
  openCompaction: ChatTranscriptCompactionCard | null;
  passCostUsd: number;
  latestCompaction?: CompactionSessionEntry;
  latestCompactionPathIndex: number;
}

function addMessage(state: WalkState, message: AgentMessage): void {
  state.items.push({ kind: "message", message, index: state.messageIndex });
  state.messageIndex += 1;
  state.openCompaction = null;
}

function addCompaction(state: WalkState, entry: CompactionSessionEntry, pathIndex: number): void {
  state.latestCompaction = entry;
  state.latestCompactionPathIndex = pathIndex;
  const card: ChatTranscriptCompactionCard = {
    kind: "compaction",
    id: entry.id,
    summary: messageText(entry.summary),
  };
  state.items.push(card);
  state.openCompaction = card;
}

function addAudit(state: WalkState, entryId: string, event: ActionAuditCompactionEvent): void {
  if (event.action === "start") {
    state.passCostUsd = 0;
    return;
  }
  if (event.action !== "end") return;
  const costUsd = event.costUsd ?? state.passCostUsd;
  state.passCostUsd = 0;
  if (event.status === "compacted") {
    if (state.openCompaction) {
      state.openCompaction.result = compactionResult(event);
      state.openCompaction = null;
    }
    return;
  }
  if (event.status !== "skipped") return;
  const reason = noticeReason(event);
  if (!reason) return;
  state.items.push({ kind: "notice", id: entryId, reason, text: noticeText({ ...event, costUsd }) });
}

function addPathEntry(state: WalkState, entry: SessionEntry, pathIndex: number): void {
  if (entry.type === "message") {
    addMessage(state, entry.message);
  } else if (entry.type === "compaction_usage") {
    state.passCostUsd += entry.usage.cost?.total ?? 0;
  } else if (entry.type === "compaction") {
    addCompaction(state, entry, pathIndex);
  } else if (entry.type === "action_audit" && entry.event.category === "compaction") {
    addAudit(state, entry.id, entry.event);
  }
}

function mergeMessages(path: readonly SessionEntry[], extraMessages: readonly AgentMessage[]): AgentMessage[] {
  const branchMessages = path.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  const seen = new Set<AgentMessage>(branchMessages);
  const messages = [...branchMessages];
  for (const message of extraMessages) {
    if (isSummaryMessage(message) || seen.has(message)) continue;
    seen.add(message);
    messages.push(message);
  }
  return messages;
}

function contextStartIndexFor(path: readonly SessionEntry[], state: WalkState, messageCount: number): number | undefined {
  if (!state.latestCompaction) return undefined;
  const compaction = state.latestCompaction;
  const keptPosition = path.findIndex(
    (entry, index) => index < state.latestCompactionPathIndex && entry.id === compaction.firstKeptEntryId,
  );
  if (keptPosition >= 0 && path[keptPosition]?.type === "message") {
    return messageCountBefore(path, keptPosition);
  }
  const from = keptPosition >= 0 ? keptPosition : state.latestCompactionPathIndex + 1;
  const nextMessage = path.findIndex((entry, index) => index >= from && entry.type === "message");
  return nextMessage >= 0 ? messageCountBefore(path, nextMessage) : messageCount;
}

/**
 * Build the chat window's view of the active branch: every message entry the
 * session kept, the committed compaction cards where they ran, saved cards for
 * skipped/stopped passes, and the cut line where the model's context starts.
 * Live messages the session has not appended yet are included after the branch.
 */
export function buildChatTranscript(
  entries: SessionEntry[],
  leafId: string | null,
  extraMessages: readonly AgentMessage[] = [],
): ChatTranscript {
  const path = getSessionPath(entries, leafId);
  const messages = mergeMessages(path, extraMessages);
  const branchCount = path.filter((entry) => entry.type === "message").length;
  const state: WalkState = {
    items: [],
    messageIndex: 0,
    openCompaction: null,
    passCostUsd: 0,
    latestCompactionPathIndex: -1,
  };
  path.forEach((entry, pathIndex) => addPathEntry(state, entry, pathIndex));
  for (let index = branchCount; index < messages.length; index += 1) {
    state.items.push({ kind: "message", message: messages[index], index });
  }
  const contextStartIndex = contextStartIndexFor(path, state, messages.length);
  return {
    items: state.items,
    messages,
    ...(contextStartIndex !== undefined ? { contextStartIndex } : {}),
  };
}
