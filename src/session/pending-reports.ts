import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { transcriptChildRuns, type TranscriptChildRuns } from "../agent/agent-problems";
import { messageText, parseSubagentReport, subagentRunKey } from "../agent/subagent-reports";
import { getSessionPath, type SessionEntry } from "./jsonl";

/**
 * A waiting subagent report stored in the session file (D6, G7). It is
 * replayed as an append-only queue on the active branch, bound to its session
 * id, and deduplicated by run key (dispatch tool-call id + child id).
 */
export interface PendingReportRecord {
  key: string;
  toolCallId: string;
  childId: string;
  message: AgentMessage;
}

/** The report identity of one user message, or null for any other message. */
export function pendingReportFromMessage(message: AgentMessage): Omit<PendingReportRecord, "message"> | null {
  if (message.role !== "user") return null;
  const report = parseSubagentReport(messageText(message));
  if (!report) return null;
  return {
    key: subagentRunKey(report.toolCallId, report.childId),
    toolCallId: report.toolCallId,
    childId: report.childId,
  };
}

/** Replay the pending-report queue on the active branch: enqueue sets, done clears. */
export function pendingReportsOnBranch(
  entries: readonly SessionEntry[],
  leafId: string | null,
  sessionId: string,
): PendingReportRecord[] {
  const pending = new Map<string, PendingReportRecord>();
  for (const entry of getSessionPath(entries as SessionEntry[], leafId)) {
    if (entry.type === "pending_report") {
      if (entry.sessionId !== sessionId) continue;
      const identity = pendingReportFromMessage(entry.message);
      if (!identity) continue;
      pending.delete(identity.key);
      pending.set(identity.key, { ...identity, message: entry.message });
    } else if (entry.type === "pending_report_done") {
      if (entry.sessionId !== sessionId) continue;
      if (typeof entry.toolCallId === "string" && typeof entry.childId === "string") {
        pending.delete(subagentRunKey(entry.toolCallId, entry.childId));
      }
    }
  }
  return [...pending.values()];
}

/** Run keys of the reports already present in the branch's message entries (the file, not the compacted context). */
export function reportedRunKeysOnBranch(entries: readonly SessionEntry[], leafId: string | null): Set<string> {
  const messages = getSessionPath(entries as SessionEntry[], leafId).flatMap((entry) =>
    entry.type === "message" ? [entry.message] : [],
  );
  return reportedRunKeysInMessages(messages);
}

/** Run keys of the reports already present in a transcript. */
export function reportedRunKeysInMessages(messages: readonly AgentMessage[]): Set<string> {
  const keys = new Set<string>();
  for (const message of messages) {
    const identity = pendingReportFromMessage(message);
    if (identity) keys.add(identity.key);
  }
  return keys;
}

/** Whether a waiting report still belongs to the transcript after a rewind (dispatch kept). */
export function keepsPendingReport(
  record: Pick<PendingReportRecord, "key" | "toolCallId">,
  runs: TranscriptChildRuns,
): boolean {
  return runs.toolCallIds.has(record.toolCallId) || runs.runKeys.has(record.key);
}

/** The waiting reports a transcript rewrite keeps: not delivered, and their dispatch still kept. */
export function pendingReportsToKeep(
  entries: readonly SessionEntry[],
  leafId: string | null,
  sessionId: string,
  messages: readonly AgentMessage[],
): PendingReportRecord[] {
  const reported = reportedRunKeysInMessages(messages);
  const runs = transcriptChildRuns(messages);
  return pendingReportsOnBranch(entries, leafId, sessionId).filter(
    (record) => !reported.has(record.key) && keepsPendingReport(record, runs),
  );
}
