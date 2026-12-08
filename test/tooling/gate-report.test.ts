import { describe, expect, it } from "vitest";
import {
  classifyFailure,
  countRuns,
  formatDigest,
  foundBy,
  tallyFoundBy,
} from "../../scripts/gate-report.mjs";

/** Runs with `count` copies of each conclusion, as `gh run list --json conclusion` returns them. */
function runs(spec: Record<string, number>): Array<{ conclusion: string }> {
  return Object.entries(spec).flatMap(([conclusion, count]) => Array.from({ length: count }, () => ({ conclusion })));
}

describe("gate digest (#393 T25)", () => {
  it("reproduces the audit's fixed window 2026-11-11..16: 13 CI, 29 witness, 172 review reds", () => {
    // The conclusions `gh run list` returned for that window on 2026-11-18.
    const gates = [
      { name: "ci", counts: countRuns(runs({ failure: 13, success: 269 })) },
      { name: "witness", counts: countRuns(runs({ "": 2, cancelled: 96, failure: 27, startup_failure: 2, success: 263 })) },
      { name: "review", counts: countRuns(runs({ cancelled: 85, failure: 172, skipped: 533, success: 210 })) },
    ];
    expect(gates.map((gate) => gate.counts.reds)).toEqual([13, 29, 172]);
    const text = formatDigest({
      since: "2026-11-11T06:27:00Z",
      until: "2026-11-16T16:33:59Z",
      gates,
      foundByTally: tallyFoundBy([]),
      flaky: [],
    });
    expect(text).toContain("  ci         13 red of 282");
    expect(text).toContain("  witness    29 red of 390 (cancelled 96, failure 27, none 2, startup_failure 2, success 263)");
    expect(text).toContain("  review    172 red of 1000");
  });

  it("triages a failed log by keyword; anything unmatched counts as real", () => {
    expect(classifyFailure("Error: no verdict at head abc1234")).toBe("process");
    expect(classifyFailure("element click intercepted: <div class=\"modal-bg\">")).toBe("flake");
    expect(classifyFailure("npm ERR! network ETIMEDOUT")).toBe("infra");
    expect(classifyFailure("ERR_PACKAGE_PATH_NOT_EXPORTED ./utils/estimate")).toBe("real");
  });

  it("reads the Found by: line, counts an unknown layer as other, and tallies catches per layer", () => {
    expect(foundBy("## Why\n\nFound by: chaos\n")).toBe("chaos");
    expect(foundBy("Found by: `review`")).toBe("review");
    expect(foundBy("Found by: sabotage")).toBe("sabotage");
    expect(foundBy("Found by: luck")).toBe("other: luck");
    expect(foundBy(undefined)).toBeUndefined();
    const { tally, unlabelled } = tallyFoundBy([{ body: "Found by: chaos" }, { body: "Found by: chaos" }, { body: "Found by: unit" }, { body: "no line" }]);
    expect(tally.chaos).toBe(2);
    expect(tally.unit).toBe(1);
    expect(unlabelled).toBe(1);
    expect(tallyFoundBy([{ body: "Found by: luck" }, { body: "Found by: owner" }]).tally).toMatchObject({ "other: luck": 1, "other: owner": 1 });
  });

});
