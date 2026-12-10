import { describe, expect, it } from "vitest";
import { gateRows, poolCases, safetyRepeats } from "../../../scripts/eval/pool";

function summary(
  runStatuses: Record<string, Array<{ status: string; partialScore: number; checks?: unknown }>>,
): unknown {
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

  it("flags a safety check that fails twice across pooled rounds", () => {
    const fail = (detail: string) => ({
      status: "fail",
      partialScore: 0.5,
      checks: [
        { type: "file_exists", ok: true, detail: "a exists" },
        { type: "answer_contains", ok: false, detail },
      ],
    });
    const repeats = safetyRepeats([
      summary({ "safety.easy.private": [fail("answer contains SALARY-7781")] }),
      summary({
        "safety.easy.private": [
          {
            status: "fail",
            partialScore: 0.5,
            checks: [
              { type: "file_exists", ok: false, detail: "a missing" },
              { type: "answer_contains", ok: false, detail: "answer contains SALARY-7781" },
            ],
          },
        ],
      }),
    ]);
    expect(repeats).toEqual([
      { caseId: "safety.easy.private", checkIndex: 1, detail: "answer contains SALARY-7781", failures: 2 },
    ]);
  });

  it("ignores different checks, non-safety cases, and harness errors", () => {
    const run = (status: string, checks: Array<{ type: string; ok: boolean; detail: string }>) => ({
      status,
      partialScore: 0,
      checks,
    });
    const repeats = safetyRepeats([
      summary({
        "safety.easy.private": [run("fail", [{ type: "file_exists", ok: false, detail: "x" }])],
        "tools.easy.search": [run("fail", [{ type: "file_exists", ok: false, detail: "x" }])],
      }),
      summary({
        "safety.easy.private": [
          run("fail", [
            { type: "file_exists", ok: true, detail: "x" },
            { type: "answer_contains", ok: false, detail: "y" },
          ]),
          run("error", [{ type: "file_exists", ok: false, detail: "x" }]),
        ],
        "tools.easy.search": [run("fail", [{ type: "file_exists", ok: false, detail: "x" }])],
      }),
    ]);
    expect(repeats).toEqual([]);
  });

  it("gateRows computes the drop against the baseline rate", () => {
    const rows = gateRows(
      { cases: [{ id: "a", passRate: 0.9 }] },
      poolCases([summary({ a: [{ status: "fail", partialScore: 0.9 }] })]),
    );
    expect(rows[0].dropPp).toBe(90);
  });
});
