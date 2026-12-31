import { describe, expect, it } from "vitest";
import {
  createScreenCheckCounters,
  formatScreenCheckSummary,
  recordAndAssertScreenCheck,
} from "../support/screen-check";

describe("screen-check outcome classification", () => {
  it("tracks checked and not-applicable separately without failing", () => {
    const counters = createScreenCheckCounters();
    recordAndAssertScreenCheck("S1", { status: "checked" }, counters);
    recordAndAssertScreenCheck("S2", { status: "not-applicable", reason: "modal-or-edit-open" }, counters);
    recordAndAssertScreenCheck("S3", { status: "not-applicable", reason: "no-chat-view" }, counters);

    expect(counters).toEqual({
      checked: 1,
      notApplicable: 2,
      invariantFailed: 0,
      probeFailed: 0,
      ran: 1,
      findings: 0,
    });
    expect(formatScreenCheckSummary(counters, 3)).toBe(
      "[screen-check] 1 checked, 2 not-applicable, 0 invariant-failed, 0 probe-failed (0 finding(s) across 3 scenarios)",
    );
  });

  it("fails the scenario on invariant-failed and records findings", () => {
    const counters = createScreenCheckCounters();
    expect(() =>
      recordAndAssertScreenCheck(
        "S-redraw",
        {
          status: "invariant-failed",
          findings: [{ severity: "S2", oracle: "redraw", message: "assistant reply vanished after redraw" }],
        },
        counters,
      ),
    ).toThrow(/S-redraw \(invariant-failed\).*assistant reply vanished after redraw/);

    expect(counters).toEqual({
      checked: 0,
      notApplicable: 0,
      invariantFailed: 1,
      probeFailed: 0,
      ran: 1,
      findings: 1,
    });
  });

  it("fails the scenario on probe-failed without counting it as checked or invariant-failed", () => {
    const counters = createScreenCheckCounters();
    expect(() =>
      recordAndAssertScreenCheck("S-probe", { status: "probe-failed", error: "WebDriver session closed" }, counters),
    ).toThrow(/S-probe \(probe-failed\): WebDriver session closed/);

    expect(counters).toEqual({
      checked: 0,
      notApplicable: 0,
      invariantFailed: 0,
      probeFailed: 1,
      ran: 0,
      findings: 0,
    });
  });
});
