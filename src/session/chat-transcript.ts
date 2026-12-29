import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { formatCompactionSummary, formatUsd, isSummaryMessage } from "../agent/compaction";
import type { ActionAuditCompactionEvent } from "../agent/action-audit-types";
import { messageText } from "../agent/message-content";
import { historyEntries, historyMessages, summarizedCount, type PathEntry } from "./history-path";
import { isHealedResult } from "./dangling-tool-calls";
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
  // Records before 1.5.0 have no overhead. They never drew a card, and an old rewind moved them to the end.
  if (!reason || event.overheadTokens === undefined) return undefined;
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
  const before = event.estimatedTokens;
  const after = event.conversationAfterTokens;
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

interface WalkState {
  items: ChatTranscriptItem[];
  messageIndex: number;
  openCompaction: ChatTranscriptCompactionCard | null;
  passCostUsd: number;
  latestCompactionPathIndex: number;
}

function addMessage(state: WalkState, message: AgentMessage): void {
  state.items.push({ kind: "message", message, index: state.messageIndex });
  state.messageIndex += 1;
  state.openCompaction = null;
}

function addCompaction(state: WalkState, entry: CompactionSessionEntry, pathIndex: number): void {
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
  } else if (entry.type === "action_audit" && entry.event.category === "compaction" && !entry.rewound) {
    addAudit(state, entry.id, entry.event);
  }
}

function mergeMessages(
  history: readonly PathEntry[],
  extraMessages: readonly AgentMessage[],
  branch: readonly PathEntry[],
): AgentMessage[] {
  const branchMessages = historyMessages(history);
  const seen = new Set<AgentMessage>(historyMessages(branch));
  const messages = [...branchMessages];
  for (const message of extraMessages) {
    // A result made on load is no new message: at the end it could land on a later call with the same id.
    if (isSummaryMessage(message) || isHealedResult(message) || seen.has(message)) continue;
    seen.add(message);
    messages.push(message);
  }
  return messages;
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
  const path = historyEntries(getSessionPath(entries, leafId));
  // Superseded copies are still on the branch: a live message equal to one of them is not new.
  const messages = mergeMessages(path, extraMessages, getSessionPath(entries, leafId));
  const branchCount = historyMessages(path).length;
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
  const contextStartIndex = state.latestCompactionPathIndex < 0 ? undefined : summarizedCount(path, state.latestCompactionPathIndex);
  return {
    items: state.items,
    messages,
    ...(contextStartIndex !== undefined ? { contextStartIndex } : {}),
  };
}
