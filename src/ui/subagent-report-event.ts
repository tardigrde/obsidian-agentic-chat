import type { App, Component } from "obsidian";
import type { ParsedSubagentReport } from "../agent/subagent-reports";
import { renderAssistantMarkdown } from "./assistant-markdown";
import { subagentRunMeta } from "./format";
import { createOpenReportButton, SubagentReportModal } from "./report-modal";
import { openRenderedExternalLink } from "./rendered-link";
import type { SubagentReportTarget } from "./subagent-tree";
import { acHook } from "./test-hooks";

export interface SubagentReportEventHost {
  /** The transcript host, for rendering the report body as assistant-style Markdown (S3). */
  readonly app?: App;
  readonly component?: Component;
  isWebEnabled?(): boolean;
  /** The vault-relative path where a stored report artifact lives (#783). */
  artifactPath?(artifactId: string): string | undefined;
  openSubagentReport?(artifactId: string, title: string): void;
}

/** A report saved before 1.5.0-rc.2 kept only a note for the model: tell the user where the text is. */
const STORED_ONLY = "This long report is stored in full. Open it below.";

const PREVIEW_MARKER = /\n\n\[Showing the first [\d,]+ of ([\d,]+) characters\. The full report is artifact "[^"]*"\.\]\s*$/u;

/**
 * The user-facing report preview: the whole short report, or the saved head of
 * a long report (from the persisted row summary) with the remaining character
 * count parsed from its marker. The model pointer text is never shown (S3).
 */
function reportPreview(report: ParsedSubagentReport, body: string): { preview: string; remaining?: number } {
  const summary = report.summary ?? "";
  if (!report.artifactId) return { preview: summary || body };
  const match = PREVIEW_MARKER.exec(summary);
  if (match) {
    const total = Number(match[1].replace(/,/g, ""));
    const preview = summary.slice(0, match.index);
    const remaining = total - preview.length;
    return { preview, ...(Number.isFinite(remaining) && remaining > 0 ? { remaining } : {}) };
  }
  return { preview: summary || STORED_ONLY };
}

/** S2: Report ↓ opens and scrolls to the reported-back block for this child or dispatch call. */
export function openSubagentReportEvent(
  messagesEl: HTMLElement,
  target: { childId?: string; toolCallId?: string },
): boolean {
  const events = Array.from(messagesEl.querySelectorAll<HTMLDetailsElement>('[data-ac="subagent-event"]'));
  // A child id spans its `continue` runs: a call with no block yet must not open an older run.
  const match =
    target.toolCallId !== undefined
      ? events.find((event) => event.dataset.toolCallId === target.toolCallId)
      : events.find((event) => target.childId !== undefined && event.dataset.childId === target.childId);
  if (!match) return false;
  match.open = true;
  if (typeof match.scrollIntoView === "function") match.scrollIntoView({ block: "nearest" });
  return true;
}

/**
 * Report ↓ opens the matching reported-back block. A report that waits for the
 * next message (the user stopped the parent) has no block yet: open the report
 * itself, so the user can still read it.
 */
export function openSubagentReport(messagesEl: HTMLElement, target: SubagentReportTarget, host: SubagentReportEventHost): void {
  if (openSubagentReportEvent(messagesEl, target)) return;
  const title = `${target.agent ?? "Subagent"} report`;
  if (target.artifactId) host.openSubagentReport?.(target.artifactId, title);
  else if (target.summary && host.app) new SubagentReportModal(host.app, title, () => Promise.resolve(target.summary ?? "")).open();
}

function statusLabel(status: string): string {
  if (status === "done") return "reported back";
  if (status === "aborted") return "was stopped";
  return "failed";
}

/** The folded "Subagent ... reported back" block: preview, remaining count, path, and full-report button (S2–S5). */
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
  el.dataset.childId = report.childId;
  el.dataset.toolCallId = report.toolCallId;
  const meta = subagentRunMeta({
    model: report.model,
    effort: report.effort,
    durationMs: report.durationMs,
    costUsd: report.usage?.costUsd ?? report.costUsd,
  });
  const suffix = meta ? ` · ${meta}` : "";
  el.createEl("summary", {
    text: `Subagent ${report.agent} (${report.childId}) ${statusLabel(report.status)}${suffix}`,
  });
  const { preview, remaining } = reportPreview(report, body);
  const bodyEl = el.createDiv({ cls: "agentic-chat-subagent-event-body" });
  if (host.app && host.component) {
    const { app, component } = host;
    // A folded block stays inert: its Markdown (and any remote image) renders on first open.
    const render = () => {
      el.removeEventListener("toggle", onToggle);
      bodyEl.empty();
      void renderAssistantMarkdown(bodyEl, app, component, preview, {
        allowRemoteImages: host.isWebEnabled?.() === true,
        onOpenExternalLink: (target) => void openRenderedExternalLink(app, target),
      }).catch(() => {
        bodyEl.setText(preview);
      });
    };
    const onToggle = () => {
      if (el.open) render();
    };
    if (el.open) render();
    else {
      bodyEl.setText(preview);
      el.addEventListener("toggle", onToggle);
    }
  } else {
    bodyEl.addClass("markdown-rendered");
    bodyEl.setText(preview);
  }
  if (remaining !== undefined) {
    el.createDiv({
      cls: "agentic-chat-subagent-event-more",
      text: `… ${remaining.toLocaleString("en-US")} more characters`,
    });
  }
  if (report.artifactId) {
    let path: string | undefined;
    try {
      path = host.artifactPath?.(report.artifactId);
    } catch {
      // An abnormal plugin dir or a bad id must never abort the transcript render (#783).
      path = undefined;
    }
    if (path || host.openSubagentReport) {
      const footer = el.createDiv({ cls: "agentic-chat-subagent-report-footer" });
      if (path) {
        const line = footer.createDiv({ cls: "agentic-chat-subagent-report-path", text: "Full report: " });
        acHook(line.createEl("code", { text: path }), "subagent-report-path");
      }
      if (host.openSubagentReport) {
        createOpenReportButton(footer, report.artifactId, `${report.agent} report`, (artifactId, title) => {
          host.openSubagentReport?.(artifactId, title);
        });
      }
    }
  }
  return el;
}
