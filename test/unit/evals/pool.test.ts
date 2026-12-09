import { describe, expect, it } from "vitest";
import { gateRows, poolCases } from "../../../scripts/eval/pool";

function summary(runStatuses: Record<string, Array<{ status: string; partialScore: number }>>): unknown {
  return {
    cases: Object.entries(runStatuses).map(([id, runResults]) => ({ id, runResults })),
  };
}

describe("poolCases", () => {
  it("pools screen and top-up rounds, excluding skipped-budget runs", () => {
    const pooled = poolCases([
      summary({ a: [{ status: "pass", partialScore: 1 }, { status: "fail", partialScore: 0.5 }] }),
      summary({ a: [{ status: "pass", partialScore: 1 }, { status: "skipped-budget", partialScore: 0 }] }),
    ]);
    expect(pooled).toEqual([{ id: "a", executed: 3, passed: 2, errors: 0, passRate: 2 / 3, partialScore: 2.5 / 3 }]);
  });

  it("counts harness errors separately from failures", () => {
    const pooled = poolCases([summary({ a: [{ status: "error", partialScore: 0 }] })]);
    expect(pooled[0]).toMatchObject({ executed: 1, passed: 0, errors: 1, passRate: 0 });
  });

  it("gateRows computes the drop against the baseline rate", () => {
    const rows = gateRows(
      { cases: [{ id: "a", passRate: 0.9 }] },
      poolCases([summary({ a: [{ status: "fail", partialScore: 0.9 }] })]),
    );
    expect(rows[0].dropPp).toBe(90);
  });
});
