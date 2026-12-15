import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  NUMBERS_MARKER,
  buildNumbersComment,
  countsLine,
  readJobs,
  upsertComment,
} from "../../scripts/numbers-comment.mjs";

const RESULT = {
  mode: "scripted",
  verdict: "PASS",
  tiers: {
    T0: { passed: 0, failed: 0, skipped: 0, total: 0 },
    T1: { passed: 120, failed: 1, skipped: 2, total: 123 },
  },
};

describe("numbers comment", () => {
  it("counts line matches the verify output and drops empty tiers", () => {
    expect(countsLine(RESULT)).toBe("T1 120 passed, 1 failed, 2 skipped");
    expect(countsLine({ tiers: {} })).toBe("no test counts");
    expect(countsLine(null)).toBe("no test counts");
  });

  it("builds one marked comment with the counts, the witness block and the links", () => {
    const body = buildNumbersComment({
      sha: "1234567890abcdef",
      jobs: [
        { name: "e2e-2", result: { ...RESULT, verdict: "FAIL" } },
        { name: "ci", result: RESULT },
      ],
      witness: { state: "PASS", reason: "computed from the diff", block: "<!-- witness\ntest: test/a.test.ts\nsrc: src/a.ts\n-->" },
      runUrl: "https://example.test/run/1",
      witnessUrl: "https://example.test/run/2",
    });
    expect(body.startsWith(NUMBERS_MARKER)).toBe(true);
    expect(body.split(NUMBERS_MARKER)).toHaveLength(2);
    expect(body).toContain("1234567");
    expect(body).not.toContain("1234567890");
    // Sorted by job name; each row carries its own counts and verdict.
    expect(body.indexOf("| ci |")).toBeLessThan(body.indexOf("| e2e-2 |"));
    expect(body).toContain("| e2e-2 | scripted | FAIL | T1 120 passed, 1 failed, 2 skipped |");
    expect(body).toContain("PASS: computed from the diff");
    expect(body).toContain("test: test/a.test.ts");
    expect(body).toContain("[CI run and artifacts](https://example.test/run/1)");
    expect(body).toContain("[Witness run](https://example.test/run/2)");
  });

  it("says so when nothing has finished and never invents a pass", () => {
    const body = buildNumbersComment({ sha: "abc", jobs: [], witness: null });
    expect(body).toContain("No test run has finished at this head yet.");
    expect(body).toContain("Not finished at this head yet.");
    expect(body).not.toContain("PASS");
  });

  it("shows an unreadable artifact as unreadable, and escapes table cells", () => {
    const body = buildNumbersComment({
      sha: "abc",
      jobs: [
        { name: "bad|name", result: null },
      ],
      witness: { state: "FAIL", reason: "no test fails" },
    });
    expect(body).toContain("| bad\\|name | - | unreadable | - |");
    expect(body).toContain("FAIL: no test fails");
  });

  it("reads run-result.json from artifact folders and survives a torn file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "numbers-"));
    try {
      mkdirSync(path.join(dir, "run-result-ci", "logs", "verify", "x"), { recursive: true });
      writeFileSync(path.join(dir, "run-result-ci", "logs", "verify", "x", "run-result.json"), JSON.stringify(RESULT));
      mkdirSync(path.join(dir, "run-result-e2e-1"), { recursive: true });
      writeFileSync(path.join(dir, "run-result-e2e-1", "run-result.json"), "{ torn");
      const jobs = readJobs(dir).sort((a, b) => a.name.localeCompare(b.name));
      expect(jobs.map((job) => job.name)).toEqual(["ci", "e2e-1"]);
      expect(jobs[0].result?.verdict).toBe("PASS");
      expect(jobs[1].result).toBeNull();
      expect(readJobs(path.join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("updates the marked comment on the second push and creates it on the first", () => {
    const calls: { args: string[]; input?: string }[] = [];
    const make = (comments: unknown[]) => (args: string[], input?: string) => {
      calls.push({ args, input });
      return args.includes("--paginate") ? JSON.stringify([comments]) : "";
    };
    const first = upsertComment({ repo: "o/r", pr: 5, body: "B1", run: make([{ id: 9, body: "hello" }]) });
    expect(first.action).toBe("created");
    expect(calls.at(-1)?.args).toEqual(["api", "--method", "POST", "repos/o/r/issues/5/comments", "--input", "-"]);
    const second = upsertComment({
      repo: "o/r",
      pr: 5,
      body: "B2",
      run: make([{ id: 9, body: "hello" }, { id: 11, body: `${NUMBERS_MARKER}\nold` }]),
    });
    expect(second).toEqual({ action: "updated", id: 11 });
    expect(calls.at(-1)?.args).toEqual(["api", "--method", "PATCH", "repos/o/r/issues/comments/11", "--input", "-"]);
    expect(JSON.parse(calls.at(-1)?.input ?? "{}")).toEqual({ body: "B2" });
  });
});
