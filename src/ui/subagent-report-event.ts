import type { ParsedSubagentReport } from "../agent/subagent-reports";
import { truncateText } from "./format";
import { createOpenReportButton } from "./report-modal";
import { acHook } from "./test-hooks";

export interface SubagentReportEventHost {
  /** The vault-relative path where a stored report artifact lives (#783). */
  artifactPath?(artifactId: string): string | undefined;
  openSubagentReport?(artifactId: string, title: string): void;
}

function statusLabel(status: string): string {
  if (status === "done") return "reported back";
  if (status === "aborted") return "was stopped";
  return "failed";
}

/** The folded "Subagent ... reported back" block: head preview, stored path, and full-report button (#783). */
export function renderSubagentReportEvent(
  messagesEl: HTMLElement,
  report: ParsedSubagentReport,
  body: string,
  host: SubagentReportEventHost,
): HTMLElement {
  const el = acHook(
    messagesEl.createEl("details", { cls: ["agentic-chat-subagent-event", `is-${report.status}`] }),
    "subagent-event",
  );
  el.createEl("summary", { text: `Subagent ${report.agent} (${report.childId}) ${statusLabel(report.status)}` });
  el.createEl("pre", { text: report.artifactId ? truncateText(body, 4_000) : body });
  if (report.artifactId) {
    let path: string | undefined;
    try {
      path = host.artifactPath?.(report.artifactId);
    } catch {
      // An abnormal plugin dir or a bad id must never abort the transcript render (#783).
      path = undefined;
    }
    if (path) {
      const line = el.createDiv({ cls: "agentic-chat-subagent-report-path", text: "Full report: " });
      acHook(line.createEl("code", { text: path }), "subagent-report-path");
    }
    if (host.openSubagentReport) {
      createOpenReportButton(el, report.artifactId, `${report.agent} report`, (artifactId, title) => {
        host.openSubagentReport?.(artifactId, title);
      });
    }
  }
  return el;
}
