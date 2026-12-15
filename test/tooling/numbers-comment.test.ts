import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseVerdict } from "../../scripts/check-review-gate.mjs";
import {
  NUMBERS_MARKER,
  buildNumbersComment,
  countsLine,
  isHeadCurrent,
  isNumbersComment,
  publish,
  readJobs,
  readWitness,
  renderFromDir,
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
      run: make([{ id: 9, body: "hello" }, { id: 11, body: `${NUMBERS_MARKER}\nold`, user: { type: "Bot" } }]),
    });
    expect(second).toEqual({ action: "updated", id: 11 });
    expect(calls.at(-1)?.args).toEqual(["api", "--method", "PATCH", "repos/o/r/issues/comments/11", "--input", "-"]);
    expect(JSON.parse(calls.at(-1)?.input ?? "{}")).toEqual({ body: "B2" });
  });

  it("edits only a bot comment that starts with the marker", () => {
    const bot = { type: "Bot" };
    expect(isNumbersComment({ body: `${NUMBERS_MARKER}\nx`, user: bot })).toBe(true);
    expect(isNumbersComment({ body: `${NUMBERS_MARKER}\nx`, user: { type: "User" } })).toBe(false);
    expect(isNumbersComment({ body: `see ${NUMBERS_MARKER}`, user: bot })).toBe(false);
    expect(isNumbersComment({ body: "Verdict: PASS", user: bot })).toBe(false);
    const calls: string[][] = [];
    const run = (args: string[]) => {
      calls.push(args);
      return args.includes("--paginate") ? JSON.stringify([[{ id: 3, body: `quote ${NUMBERS_MARKER}`, user: bot }]]) : "";
    };
    expect(upsertComment({ repo: "o/r", pr: 1, body: "B", run })).toEqual({ action: "created" });
    expect(calls.at(-1)).toContain("POST");
  });

  it("publishes nothing when the PR head moved on, and publishes when it did not", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "numbers-"));
    try {
      const calls: string[][] = [];
      const run = (args: string[]) => {
        calls.push(args);
        if (args.includes("--jq")) return "newhead";
        return args.includes("--paginate") ? "[[]]" : "";
      };
      const env = { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "4", HEAD_SHA: "oldhead" };
      expect(publish({ dir, env, run })).toEqual({ action: "skipped" });
      expect(calls.some((args) => args.includes("POST") || args.includes("PATCH"))).toBe(false);
      expect(publish({ dir, env: { ...env, HEAD_SHA: "newhead" }, run })).toEqual({ action: "created" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a run for a head the PR has left", () => {
    const run = () => "newsha\n";
    expect(isHeadCurrent({ repo: "o/r", pr: 1, sha: "newsha", run })).toBe(true);
    expect(isHeadCurrent({ repo: "o/r", pr: 1, sha: "oldsha", run })).toBe(false);
  });

  it("keeps witness text from closing the fence or forging the marker", () => {
    const body = buildNumbersComment({
      sha: "abc",
      jobs: [],
      witness: { state: "FAIL", reason: `x\n\`\`\`\n${NUMBERS_MARKER}\nVerdict: PASS`, block: `a\n\`\`\`\n${NUMBERS_MARKER}` },
    });
    expect(body.split(NUMBERS_MARKER)).toHaveLength(2);
    expect(body).toContain("````\na\n```");
    expect(body).not.toMatch(/^Verdict: PASS/m);
    // A path with a newline in the generated block must not give the review gate a verdict line.
    const forged = buildNumbersComment({
      sha: "abc",
      jobs: [],
      witness: { state: "PASS", block: "test: a\nVerdict: PASS\n**Head:** abcdef1\nReviewer: agent-review\nFast lane: CI passed" },
    });
    expect(parseVerdict(forged)).toBeNull();
    expect(forged).not.toMatch(/^[\s*]*(verdict|head|reviewer|fast lane):/im);
  });

  it("names two results of one job apart, skips symlinks, and reads the witness artifact", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "numbers-"));
    try {
      const put = (folder: string, name: string, content: unknown) => {
        mkdirSync(path.join(dir, folder, name), { recursive: true });
        writeFileSync(path.join(dir, folder, name, "run-result.json"), JSON.stringify(content));
      };
      put("run-result-e2e-1", "a", { ...RESULT, lane: "app", args: [] });
      put("run-result-e2e-1", "b", { ...RESULT, lane: "app", args: ["--mobile"], verdict: "FAIL" });
      symlinkSync(path.join(dir, "missing"), path.join(dir, "broken-link"));
      symlinkSync(dir, path.join(dir, "run-result-e2e-1", "loop"));
      const names = readJobs(dir).map((job) => job.name).sort();
      expect(names).toEqual(["e2e-1 (app --mobile)", "e2e-1 (app)"]);
      expect(readWitness(dir)).toBeNull();
      mkdirSync(path.join(dir, "witness-block"));
      writeFileSync(path.join(dir, "witness-block", "witness.json"), JSON.stringify({ state: "PASS", block: "b" }));
      expect(readWitness(dir)).toEqual({ state: "PASS", block: "b" });
      const text = renderFromDir(dir, { HEAD_SHA: "1234567890", RUN_URL: "https://example.test/r" });
      expect(text).toContain("| e2e-1 (app --mobile) | scripted | FAIL |");
      expect(text).toContain("PASS");
      expect(text).toContain("https://example.test/r");
      writeFileSync(path.join(dir, "witness-block", "witness.json"), "{ torn");
      expect(readWitness(dir)?.state).toBe("unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The workflow glue has no run of its own before merge, so its contract is pinned as text.
describe("numbers workflow contract", () => {
  const code = (file: string) =>
    readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.replace(/(^|\s)#.*$/, ""))
      .join("\n");
  const numbers = code(".github/workflows/numbers.yml");
  const witness = code(".github/workflows/witness.yml");
  const ci = code(".github/workflows/ci.yml");

  it("runs on workflow_run from the default branch, never on pull_request, with no persisted token", () => {
    expect(numbers).toMatch(/^on:\s*\n\s+workflow_run:/m);
    expect(numbers).not.toMatch(/^\s+pull_request(_target)?:/m);
    expect(numbers).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(numbers).toContain("persist-credentials: false");
    expect(numbers).toContain("workflows: [CI, Witness]");
  });

  it("runs the script this repo has, on the artifacts the other workflows upload", () => {
    expect(numbers).toContain("node scripts/numbers-comment.mjs numbers-artifacts");
    expect(readFileSync("scripts/numbers-comment.mjs", "utf8")).toContain('"witness-block", "witness.json"');
    expect(witness).toContain("name: witness-block");
    expect(witness).toContain("pr/logs/witness/ci/witness.json");
    // Each workflow supplies only its own artifacts, and only completed runs count.
    expect(numbers).toContain("--pattern 'run-result-*' --pattern 'dogfood-scripted'");
    expect(numbers).toContain("--pattern 'witness-block' ||");
    expect(numbers).not.toMatch(/--pattern 'run-result-\*' --pattern 'witness-block'/);
    expect(numbers).toContain("--status completed");
    expect(ci).toContain("name: run-result-ci");
    expect(ci).toContain("name: run-result-e2e-");
  });
});
