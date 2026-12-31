import type { OracleFinding } from "../../scripts/chaos/oracles";

export type ScreenCheckNotApplicableReason = "modal-or-edit-open" | "no-chat-view";

export type RedrawCheckResult =
  | { status: "checked" }
  | { status: "not-applicable"; reason: ScreenCheckNotApplicableReason }
  | { status: "invariant-failed"; findings: OracleFinding[] }
  | { status: "probe-failed"; error: string };

export interface ScreenCheckCounters {
  checked: number;
  notApplicable: number;
  invariantFailed: number;
  probeFailed: number;
  /** Scenarios where the redraw check actually executed (`checked + invariantFailed`). */
  ran: number;
  findings: number;
}

export function createScreenCheckCounters(): ScreenCheckCounters {
  return {
    checked: 0,
    notApplicable: 0,
    invariantFailed: 0,
    probeFailed: 0,
    ran: 0,
    findings: 0,
  };
}

/**
 * Record the 4-way redraw check outcome and fail on invariant or probe errors.
 * `not-applicable` passes without pretending the check ran.
 */
export function recordAndAssertScreenCheck(
  scenarioId: string,
  result: RedrawCheckResult,
  counters: ScreenCheckCounters,
): void {
  switch (result.status) {
    case "checked":
      counters.checked += 1;
      counters.ran += 1;
      return;
    case "not-applicable":
      counters.notApplicable += 1;
      return;
    case "invariant-failed": {
      counters.invariantFailed += 1;
      counters.ran += 1;
      counters.findings += result.findings.length;
      const details = result.findings.map((finding) => `[${finding.severity}/${finding.oracle}] ${finding.message}`).join("; ");
      throw new Error(`screen check failed for ${scenarioId} (invariant-failed): ${details}`);
    }
    case "probe-failed":
      counters.probeFailed += 1;
      throw new Error(`screen check failed for ${scenarioId} (probe-failed): ${result.error}`);
  }
}

export function formatScreenCheckSummary(counters: ScreenCheckCounters, totalScenarios: number): string {
  return (
    `[screen-check] ${counters.checked} checked, ${counters.notApplicable} not-applicable, ` +
    `${counters.invariantFailed} invariant-failed, ${counters.probeFailed} probe-failed ` +
    `(${counters.findings} finding(s) across ${totalScenarios} scenarios)`
  );
}
