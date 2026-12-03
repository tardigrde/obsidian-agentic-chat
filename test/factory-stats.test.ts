import { describe, expect, it } from "vitest";
import * as stats from "../scripts/factory-stats.mjs";
import { ciRunsOldestFirst, formatTable, selectWindow, summarize } from "../scripts/factory-stats.mjs";
import { isFixed, isInfraFailure, loadCases, mergeBehaviorTests, outcome, sandboxArgs, selectCases, summarize as summarizeReplay } from "../scripts/replay.mjs";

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
    const quoted = outcome(report([{ name: "reports the crash text", status: "failed", message: "AssertionError: expected 'ok' to be 'Cannot read properties of undefined'" }]));
    expect(quoted.behaviorFailures).toEqual(["reports the crash text"]);
    const undefinedName = outcome(report([{ name: "calls a new name", status: "failed", message: "ReferenceError: healThing is not defined" }]));
    expect(undefinedName.behaviorFailures).toEqual([]);
    const after = outcome(report([{ name: "keeps the value", status: "passed" }, { name: "calls the new helper", status: "failed" }]));
    expect(isFixed(after, before.behaviorFailures)).toBe(true);
    expect(isFixed(outcome(report([{ name: "keeps the value", status: "failed" }])), before.behaviorFailures)).toBe(false);
    expect(isFixed(outcome(null), before.behaviorFailures)).toBe(false);
    expect(isFixed(after, [])).toBe(false);
  });

  it("hides the home folder and the checkouts, then mounts back only what a run needs", () => {
    const args = sandboxArgs(
      {
        dir: "/tmp/replay-1",
        home: "/home/u",
        hide: ["/home/u/repo", "/home/u/.local/share/opencode/repos"],
        expose: ["/home/u/repo/node_modules", "/home/u/.opencode"],
        writable: ["/home/u/.local/share/opencode"],
        path: "/node/bin:/usr/bin",
      },
      ["opencode", "run"],
    );
    const at = (flag: string, value: string) => args.findIndex((arg, index) => arg === flag && args[index + 1] === value);
    expect(args.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
    expect(at("--tmpfs", "/home/u")).toBeGreaterThan(0);
    // node_modules comes back after its checkout is hidden, read-only.
    expect(at("--ro-bind-try", "/home/u/repo/node_modules")).toBeGreaterThan(at("--tmpfs", "/home/u/repo"));
    // A hidden folder inside a writable one stays hidden.
    expect(at("--tmpfs", "/home/u/.local/share/opencode/repos")).toBeGreaterThan(at("--bind-try", "/home/u/.local/share/opencode"));
    const writable = args.flatMap((arg, index) => (arg === "--bind" || arg === "--bind-try" ? [args[index + 1]] : []));
    expect(writable).toEqual(["/home/u/.local/share/opencode", "/tmp/replay-1"]);
    expect(args.slice(at("--setenv", "PATH"), at("--setenv", "PATH") + 3)).toEqual(["--setenv", "PATH", "/node/bin:/usr/bin"]);
    expect(args).toContain("--die-with-parent");
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["opencode", "run"]);
  });

  it("gives the sandbox no host environment and no host processes", () => {
    const args = sandboxArgs({ dir: "/tmp/replay-1", home: "/home/u", path: "/usr/bin" }, ["opencode", "run"]);
    const clear = args.indexOf("--clearenv");
    expect(clear).toBeGreaterThan(0);
    const set = args.flatMap((arg, index) => (arg === "--setenv" ? [index] : []));
    expect(set.every((index) => index > clear)).toBe(true);
    expect(set.map((index) => args[index + 1]).sort()).toEqual(["HOME", "LANG", "PATH"]);
    expect(args).toContain("--unshare-pid");
  });

  it("keeps a node_modules under /tmp: the private /tmp is mounted first", () => {
    const args = sandboxArgs({ dir: "/tmp/replay-1", home: "/home/u", expose: ["/tmp/repo/node_modules"] }, ["true"]);
    const at = (flag: string, value: string) => args.findIndex((arg, index) => arg === flag && args[index + 1] === value);
    expect(at("--tmpfs", "/tmp")).toBeLessThan(at("--ro-bind-try", "/tmp/repo/node_modules"));
    expect(at("--tmpfs", "/tmp")).toBeLessThan(at("--bind", "/tmp/replay-1"));
  });

  it("does not score a run whose test report is missing", () => {
    expect(outcome(null).ran).toBe(false);
    expect(outcome(report([{ name: "a", status: "passed" }])).ran).toBe(true);
  });

  it("keeps saved behavior tests when validation finds none, and refuses an unknown case", () => {
    const data = { cases: [{ pr: 1, behaviorTests: ["old"] }, { pr: 2, behaviorTests: ["x"] }] };
    mergeBehaviorTests(data, [{ pr: 1, behaviorTests: [] }, { pr: 2, behaviorTests: ["y"] }]);
    expect(data.cases).toEqual([{ pr: 1, behaviorTests: ["old"] }, { pr: 2, behaviorTests: ["y"] }]);
    const cases = [{ pr: 1 }, { pr: 2 }];
    expect(selectCases(cases, 0)).toEqual(cases);
    expect(selectCases(cases, 2)).toEqual([{ pr: 2 }]);
    expect(() => selectCases(cases, 9)).toThrow(/no case #9/);
  });

  it("does not score a worker that never ran", () => {
    expect(isInfraFailure({ exit: null, timedOut: false, log: "" })).toBe(true);
    expect(isInfraFailure({ exit: 1, timedOut: false, log: "" })).toBe(true);
    expect(isInfraFailure({ exit: 1, timedOut: false, log: "gave up" })).toBe(false);
    expect(isInfraFailure({ exit: null, timedOut: true, log: "" })).toBe(false);
    expect(isInfraFailure({ exit: 1, timedOut: false, log: "bwrap: Can't mount tmpfs" })).toBe(true);
    // A worker that crashed with an error text but changed nothing never worked on the case.
    expect(isInfraFailure({ exit: 1, timedOut: false, log: "Error: model not found", changed: false })).toBe(true);
    expect(isInfraFailure({ exit: 1, timedOut: false, log: "Error: model not found", changed: true })).toBe(false);
    // Exit 0 with no change: the worker gave up, which is a miss.
    expect(isInfraFailure({ exit: 0, timedOut: false, log: "done", changed: false })).toBe(false);
    expect(summarizeReplay([{ valid: true, fixed: true }, { valid: true, infra: true, fixed: false }])).toMatchObject({ valid: 1, infra: 1, rate: 1 });
  });

  it("counts the fix rate over valid cases only", () => {
    expect(summarizeReplay([{ valid: true, fixed: true }, { valid: true, fixed: false }, { valid: false, fixed: false }])).toEqual({
      cases: 3,
      valid: 2,
      infra: 0,
      fixed: 1,
      rate: 0.5,
    });
  });

  // CI checks out one commit, so the history is checked by `npm run replay -- --validate`.
  it("has a complete case list: a report, a merge commit, test files, and behavior tests", () => {
    const cases = loadCases();
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const testCase of cases) {
      expect(testCase.report.length, `#${testCase.pr} report`).toBeGreaterThan(20);
      expect(testCase.merge, `#${testCase.pr} merge`).toMatch(/^[0-9a-f]{40}$/);
      expect(testCase.tests.every((file) => /^test\/[\w-]+\.test\.ts$/.test(file)), `#${testCase.pr} tests`).toBe(true);
      expect(testCase.behaviorTests?.length, `#${testCase.pr} behavior tests`).toBeGreaterThan(0);
    }
  });
});
