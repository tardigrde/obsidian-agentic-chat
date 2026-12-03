import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { formatTable, summarize } from "../scripts/factory-stats.mjs";
import { isFixed, loadCases, outcome, summarize as summarizeReplay } from "../scripts/replay.mjs";

const pr = (title: string, extra: Partial<{ body: string; comments: string[]; ciRuns: Array<{ conclusion: string; seconds: number }> }> = {}) => ({
  number: 1,
  title,
  body: "",
  comments: [],
  ciRuns: [],
  ...extra,
});

describe("factory stats", () => {
  it("counts fixes, Found by layers, and the share caught by a gate before merge", () => {
    const stats = summarize([
      pr("fix: a", { body: "Found by: review" }),
      pr("fix(ui): b", { body: "x\nFound by: user\n" }),
      pr("fix: c"),
      pr("feat: d"),
    ]);
    expect(stats).toMatchObject({ window: 4, fixes: 3, fixShare: 0.75, foundBy: { review: 1, user: 1 }, foundByNamed: 2, gateCatchShare: 0.5 });
  });

  it("takes medians of CI runs, verdicts, and the first green CI time", () => {
    const stats = summarize([
      pr("feat: a", { comments: ["Verdict: PASS\nHead: abc", "hi"], ciRuns: [{ conclusion: "success", seconds: 100 }, { conclusion: "failure", seconds: 50 }] }),
      pr("feat: b", { comments: ["Verdict: FAIL", "Verdict: PASS+NOTES"], ciRuns: [{ conclusion: "success", seconds: 300 }] }),
      pr("feat: c", { ciRuns: [{ conclusion: "cancelled", seconds: 5 }, { conclusion: "success", seconds: 200 }, { conclusion: "success", seconds: 999 }] }),
    ]);
    expect(stats).toMatchObject({ ciRunsPerPr: 2, verdictsPerPr: 1, greenCiSeconds: 200 });
  });

  it("says what it cannot measure instead of guessing", () => {
    const table = formatTable(summarize([pr("feat: a")]));
    expect(table).toContain("| Bugs caught by a gate before merge | n/a |");
    expect(table).toContain("Owner turns per PR | not measured");
    expect(table).toContain("Claude tokens per PR | not measured");
  });
});

describe("replay benchmark", () => {
  const report = (tests: Array<{ name: string; status: string; message?: string }>) => ({
    testResults: [
      {
        name: "/x/test/a.test.ts",
        assertionResults: tests.map((test) => ({ fullName: test.name, status: test.status, failureMessages: test.message ? [test.message] : [] })),
      },
    ],
  });

  it("scores only behavior failures: a missing name is not a behavior test", () => {
    const before = outcome(
      report([
        { name: "keeps the value", status: "failed", message: "AssertionError: expected 1 to be 2" },
        { name: "calls the new helper", status: "failed", message: "TypeError: healThing is not a function" },
        { name: "old behavior", status: "passed" },
      ]),
    );
    expect(before.behaviorFailures).toEqual(["keeps the value"]);
    const after = outcome(report([{ name: "keeps the value", status: "passed" }, { name: "calls the new helper", status: "failed" }]));
    expect(isFixed(after, before.behaviorFailures)).toBe(true);
    expect(isFixed(outcome(report([{ name: "keeps the value", status: "failed" }])), before.behaviorFailures)).toBe(false);
    expect(isFixed(outcome(null), before.behaviorFailures)).toBe(false);
    expect(isFixed(after, [])).toBe(false);
  });

  it("counts the fix rate over valid cases only", () => {
    expect(summarizeReplay([{ valid: true, fixed: true }, { valid: true, fixed: false }, { valid: false, fixed: false }])).toEqual({
      cases: 3,
      valid: 2,
      fixed: 1,
      rate: 0.5,
    });
  });

  it("has a case list whose tests exist at each merge commit, each with behavior tests", () => {
    const cases = loadCases();
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const testCase of cases) {
      expect(testCase.report.length, `#${testCase.pr} report`).toBeGreaterThan(20);
      expect(testCase.behaviorTests?.length, `#${testCase.pr} behavior tests`).toBeGreaterThan(0);
      for (const file of testCase.tests) {
        expect(() => execFileSync("git", ["cat-file", "-e", `${testCase.merge}:${file}`]), `#${testCase.pr} ${file}`).not.toThrow();
      }
    }
  });
});
