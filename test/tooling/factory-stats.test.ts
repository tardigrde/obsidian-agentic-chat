import { describe, expect, it } from "vitest";
import * as stats from "../../scripts/factory-stats.mjs";
import {
  LEDGER_HEADER,
  ciRunsOldestFirst,
  formatTable,
  ledgerRow,
  parseReviewerUsage,
  reviewerCost,
  selectWindow,
  summarize,
  upsertLedger,
} from "../../scripts/factory-stats.mjs";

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

  it("parses reviewer usage lines and prices Ember tokens with reasoning as output", () => {
    const log = [
      "2026-12-18T11:49:51.3522391Z opencode-pr-review: usage: 43 steps, 238675 input tokens, 4959 output tokens, 25798 reasoning tokens, 2040832 cache read, 0 cache write, 603s",
      "opencode-pr-review: usage: 33 steps, 175700 input tokens, 3000 output tokens, 1000 reasoning tokens, 1000000 cache read, 0 cache write, 100s",
    ].join("\n");
    const usage = parseReviewerUsage(log);
    expect(usage).toEqual({
      steps: 76,
      input: 414375,
      output: 7959,
      reasoning: 26798,
      cacheRead: 3040832,
      cacheWrite: 0,
      seconds: 703,
      lines: 2,
    });
    expect(reviewerCost(usage)).toBe(0.047253);
    // A custom table keeps output and reasoning prices separate.
    expect(
      reviewerCost(
        { input: 1_000_000, output: 1_000_000, reasoning: 1_000_000, cacheRead: 1_000_000 },
        { input: 1, output: 2, reasoning: 3, cacheRead: 4 },
      ),
    ).toBe(10);
    expect(parseReviewerUsage("no usage line")).toMatchObject({ lines: 0, input: 0 });
  });

  it("writes one ledger line per PR and replaces it on a rerun", () => {
    const row = ledgerRow({
      pr: 733,
      rounds: 2,
      ciMinutes: 31.24,
      usage: { input: 1000000, output: 100000, reasoning: 50000, cacheRead: 2000000 },
      openToMergeHours: 0.456,
    });
    expect(LEDGER_HEADER.split("\t")).toEqual([
      "pr",
      "review_rounds",
      "ci_minutes",
      "review_input_tokens",
      "review_output_tokens",
      "review_reasoning_tokens",
      "review_cache_read",
      "review_cost_usd",
      "open_to_merge_hours",
    ]);
    expect(row).toBe("733\t2\t31.2\t1000000\t100000\t50000\t2000000\t0.1265\t0.46");
    const once = upsertLedger("", row);
    expect(once).toBe(`${LEDGER_HEADER}\n${row}\n`);
    const updated = upsertLedger(once, row.replace("733\t2", "733\t3"));
    expect(updated).toBe(`${LEDGER_HEADER}\n${row.replace("733\t2", "733\t3")}\n`);
    const two = upsertLedger(updated, ledgerRow({ pr: 734, rounds: 1, ciMinutes: 5, openToMergeHours: 1 }));
    expect(two.trim().split("\n")).toHaveLength(3);
  });
});
