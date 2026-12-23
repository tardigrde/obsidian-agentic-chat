import type { ApprovalRecord } from "../agent/approval-outcomes";
import { DENIED_OR_STOPPED_RESULTS } from "../agent/denied-results";

/** The result under a step row, and its text: a denial settled later relabels it. */
export interface StepResult {
  section: HTMLElement;
  label: HTMLElement;
  text: string;
}

/** A denied or stopped row is painted as "not run", never as an error. */
export function syncRowState(step: { status: string; declined?: boolean; row: HTMLElement }): void {
  step.row.toggleClass("is-declined", step.declined === true);
  step.row.toggleClass("is-error", step.status === "error" && !step.declined);
}

/**
 * A denied or stopped call is no error: no "Error" label, and no canned stop
 * text. Returns true when the result section was removed.
 */
export function syncStepResult(step: { status: string; declined?: boolean; result?: StepResult }): boolean {
  if (!step.result) return false;
  const { section, label, text } = step.result;
  if (step.declined && DENIED_OR_STOPPED_RESULTS.has(text.trim())) {
    section.remove();
    step.result = undefined;
    return true;
  }
  const isError = step.status === "error" && !step.declined;
  label.setText(isError ? "Error" : "Result");
  label.toggleClass("is-result", !isError);
  return false;
}

export const APPROVAL_RECORD_TEXT: Record<ApprovalRecord, string> = {
  allowed: "Allowed by you",
  always: "Allowed by you (this chat)",
  auto: "Allowed by Auto",
  denied: "Denied by you",
  stopped: "Stopped by you",
  interrupted: "Interrupted (reload)",
  blocked: "Blocked by your settings",
};
