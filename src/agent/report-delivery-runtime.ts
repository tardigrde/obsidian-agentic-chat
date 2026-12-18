import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ObsidianSessionManager } from "../session/session-manager";
import { keepsPendingReport } from "../session/pending-reports";
import { transcriptChildRuns } from "./agent-problems";
import {
  messageText,
  parseSubagentReport,
  subagentRunKey,
  SubagentReportDelivery,
} from "./subagent-reports";

export interface ReportDeliveryRuntimeOptions {
  getAgent: () => Agent | undefined;
  sessionManager: Pick<ObsidianSessionManager, "getActiveSessionPath" | "appendPendingReportTo" | "markPendingReportDelivered">;
  settleSubagentUsage: (childId: string) => void;
  isDisposed: () => boolean;
  isTurnStarting: () => boolean;
  startTurn: () => Promise<void>;
  trackWrite: (write: Promise<void>) => void;
}

/** Build the report delivery wired to the service's session file and live spend. */
export function createReportDelivery(options: ReportDeliveryRuntimeOptions): SubagentReportDelivery {
  return new SubagentReportDelivery({
    getAgent: options.getAgent,
    isDisposed: options.isDisposed,
    isTurnStarting: options.isTurnStarting,
    startTurn: options.startTurn,
    activeSessionPath: () => options.sessionManager.getActiveSessionPath(),
    persistPending: (message, sessionPath) => {
      // Bound to the file captured when the report started waiting: a swap
      // in flight must not move it into the new session (A04-M4).
      const write = options.sessionManager.appendPendingReportTo(sessionPath, message).then(() => undefined);
      options.trackWrite(write);
      return write;
    },
    onPending: (message) => {
      const report = parseSubagentReport(messageText(message));
      if (report) options.settleSubagentUsage(report.childId);
    },
    markDelivered: (message, sessionPath) =>
      options.sessionManager.markPendingReportDelivered(message, sessionPath),
  });
}

/** Drop live child counts once a dispatch result or report message carries their usage. */
export function settleMessageUsage(
  event: AgentEvent,
  sessionState: { settleSubagentUsage: (childId: string) => void },
): void {
  if (event.type !== "message_end") return;
  if (event.message.role === "toolResult") {
    sessionState.settleSubagentUsage((event.message as { toolCallId: string }).toolCallId);
  } else if (event.message.role === "user") {
    const report = parseSubagentReport(messageText(event.message));
    if (report) sessionState.settleSubagentUsage(report.childId);
  }
}

/** Keep only waiting reports whose dispatch the rewound transcript still carries (A07-M1). */
export function retainReportsForRewind(reports: SubagentReportDelivery, messages: AgentMessage[]): void {
  const runs = transcriptChildRuns(messages);
  reports.retain((message) => {
    const report = parseSubagentReport(messageText(message));
    if (!report) return false;
    return keepsPendingReport(
      { key: subagentRunKey(report.toolCallId, report.childId), toolCallId: report.toolCallId },
      runs,
    );
  });
}
