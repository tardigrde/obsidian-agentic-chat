import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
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
  sessionManager: Pick<ObsidianSessionManager, "getActiveSessionPath" | "appendPendingReportTo">;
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
  });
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

/** Close a delivered report's waiting entry after its message reaches the transcript. */
export async function markSubagentReportDelivered(
  sessionManager: Pick<ObsidianSessionManager, "markPendingReportDelivered">,
  message: AgentMessage,
): Promise<void> {
  if (message.role !== "user" || !parseSubagentReport(messageText(message))) return;
  try {
    await sessionManager.markPendingReportDelivered(message);
  } catch (error) {
    console.warn("Agentic Chat: could not mark a subagent report delivered.", error);
  }
}
