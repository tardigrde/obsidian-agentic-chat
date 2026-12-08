import { describe, expect, it } from "vitest";
import * as stats from "../../scripts/factory-stats.mjs";
import { ciRunsOldestFirst, formatTable, selectWindow, summarize } from "../../scripts/factory-stats.mjs";

// Read through the namespace: without the export, a test fails on its assertion, not on a TypeError.
const parseWindow = (args: string[]): unknown => (stats as unknown as { parseWindow?: (args: string[]) => unknown }).parseWindow?.(args);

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

  it("counts a Found by value outside the template list as other, never as no finder", () => {
    const result = summarize([pr("fix: a", { body: "Found by: owner" }), pr("fix: b", { body: "Found by: sabotage" })]);
    expect(result).toMatchObject({ foundBy: { "other: owner": 1, sabotage: 1 }, foundByNamed: 2 });
  });

  it("reads --prs as the last n merged PRs and --days as the PRs merged in the last n days", () => {
    expect(parseWindow([])).toEqual({ prs: 30 });
    expect(parseWindow(["--prs", "12"])).toEqual({ prs: 12 });
    expect(parseWindow(["--window", "12"])).toEqual({ prs: 12 });
    expect(parseWindow(["--days", "60"])).toEqual({ days: 60 });
    const listed = [
      { number: 1, mergedAt: "2026-12-07T00:00:00Z", author: { login: "me" } },
      { number: 2, mergedAt: "2026-10-01T00:00:00Z", author: { login: "me" } },
    ];
    expect(selectWindow(listed, { days: 60, now: Date.parse("2026-12-08T00:00:00Z") }).map((item) => item.number)).toEqual([1]);
  });

  it("takes medians of CI runs, verdicts, and the first green CI time", () => {
    const stats = summarize([
      pr("feat: a", { comments: ["Verdict: PASS\nHead: abc", "hi"], ciRuns: [{ conclusion: "success", seconds: 100 }, { conclusion: "failure", seconds: 50 }] }),
      pr("feat: b", { comments: ["Verdict: FAIL", "Verdict: PASS+NOTES"], ciRuns: [{ conclusion: "success", seconds: 300 }] }),
      pr("feat: c", { ciRuns: [{ conclusion: "cancelled", seconds: 5 }, { conclusion: "success", seconds: 200 }, { conclusion: "success", seconds: 999 }] }),
    ]);
    expect(stats).toMatchObject({ ciRunsPerPr: 2, verdictsPerPr: 1, greenCiSeconds: 200 });
  });

  it("takes the most recently merged PRs by people, not the first ones listed", () => {
    const listed = [
      { number: 30, mergedAt: "2026-11-02T00:00:00Z", author: { login: "me" } },
      { number: 20, mergedAt: "2026-11-01T00:00:00Z", author: { login: "me" } },
      { number: 10, mergedAt: "2026-11-05T00:00:00Z", author: { login: "me" } },
      { number: 40, mergedAt: "2026-11-09T00:00:00Z", author: { login: "renovate[bot]", is_bot: true } },
    ];
    expect(selectWindow(listed, 2).map((pr) => pr.number)).toEqual([10, 30]);
  });

  it("times the first green CI run of a PR, whatever order GitHub lists runs in", () => {
    const newestFirst = [
      { conclusion: "success", startedAt: "2026-11-01T12:00:00Z", updatedAt: "2026-11-01T12:16:39Z" },
      { conclusion: "success", startedAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:03:20Z" },
    ];
    expect(summarize([pr("feat: a", { ciRuns: ciRunsOldestFirst(newestFirst) })]).greenCiSeconds).toBe(200);
  });

  it("lists merged PRs by merge date, so a PR opened long ago is not missed", () => {
    // Read through the module, so a missing helper fails the assertion, not the import.
    const args: string[] = (stats as Record<string, unknown>).mergedListArgs ? stats.mergedListArgs("2026-11-01", 500) : [];
    expect(args.slice(args.indexOf("--search"), args.indexOf("--search") + 2)).toEqual(["--search", "merged:>=2026-11-01"]);
  });

  it("joins CI runs to a PR by its commits, not by a reused branch name", () => {
    const runs = [
      { headSha: "a1", conclusion: "success", startedAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:01:40Z" },
      { headSha: "old", conclusion: "failure", startedAt: "2026-10-01T10:00:00Z", updatedAt: "2026-10-01T10:09:00Z" },
    ];
    const join = (stats as Record<string, unknown>).ciRunsForPr ? stats.ciRunsForPr(runs, ["a1", "b2"]) : null;
    expect(join).toEqual([{ conclusion: "success", seconds: 100 }]);
  });

  it("says what it cannot measure instead of guessing", () => {
    const table = formatTable(summarize([pr("feat: a")]));
    expect(table).toContain("| Caught by a gate before merge (of fix PRs with a Found by line) | n/a |");
    expect(table).toContain("Owner turns per PR | not measured");
    expect(table).toContain("Claude tokens per PR | not measured");
  });
});
