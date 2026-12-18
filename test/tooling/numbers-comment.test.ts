import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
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

  it("keeps the marker out of table cells and tells identical results apart", () => {
    const body = buildNumbersComment({
      sha: "abc",
      jobs: [{ name: "ci", result: { ...RESULT, mode: NUMBERS_MARKER } }],
      witness: null,
    });
    expect(body.split(NUMBERS_MARKER)).toHaveLength(2);
    const dir = mkdtempSync(path.join(tmpdir(), "numbers-"));
    try {
      for (const name of ["a", "b"]) {
        mkdirSync(path.join(dir, "run-result-e2e-1", name), { recursive: true });
        writeFileSync(path.join(dir, "run-result-e2e-1", name, "run-result.json"), JSON.stringify({ ...RESULT, lane: "app", args: [] }));
      }
      expect(readJobs(dir).map((job) => job.name).sort()).toEqual(["e2e-1 (app) #1", "e2e-1 (app) #2"]);
      // A witness.json that is a link to a file outside the artifact is not read.
      mkdirSync(path.join(dir, "witness-block"));
      writeFileSync(path.join(dir, "outside.json"), JSON.stringify({ state: "PASS" }));
      symlinkSync(path.join(dir, "outside.json"), path.join(dir, "witness-block", "witness.json"));
      expect(readWitness(dir)).toBeNull();
      // The folder itself is a link to somewhere else.
      const outside = mkdtempSync(path.join(tmpdir(), "outside-"));
      writeFileSync(path.join(outside, "witness.json"), JSON.stringify({ state: "PASS" }));
      const second = mkdtempSync(path.join(tmpdir(), "numbers-"));
      symlinkSync(outside, path.join(second, "witness-block"));
      expect(readWitness(second)).toBeNull();
      rmSync(outside, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it("skips the write when the rendered numbers are unchanged and updates when they change", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "numbers-"));
    try {
      const bot = { type: "Bot" };
      const env = { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "4", HEAD_SHA: "1234567890abcdef" };
      const body = renderFromDir(dir, env);
      const current = { id: 5, user: bot, body };
      const calls: string[][] = [];
      const runWith = (comment: unknown) => (args: string[], input?: string) => {
        calls.push(args);
        if (args.includes("--jq")) return "1234567890abcdef\n";
        if (args.includes("--paginate")) return JSON.stringify([[comment]]);
        void input;
        return "";
      };
      expect(publish({ dir, env, run: runWith(current) })).toEqual({ action: "unchanged" });
      expect(calls.some((args) => args.includes("POST") || args.includes("PATCH"))).toBe(false);
      // A partial comment (for example before a late Witness/Sabotage artifact) is updated, not skipped.
      const partial = { ...current, body: `${NUMBERS_MARKER}\n### CI numbers for \`1234567\`\n\nNot finished at this head yet.\n` };
      expect(publish({ dir, env, run: runWith(partial) })).toEqual({ action: "updated", id: 5 });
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
  const sabotage = code(".github/workflows/sabotage.yml");

  it("runs on workflow_run from the default branch, never on pull_request, with no persisted token", () => {
    expect(numbers).toMatch(/^on:\s*\n\s+workflow_run:/m);
    expect(numbers).not.toMatch(/^\s+pull_request(_target)?:/m);
    expect(numbers).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(numbers).toContain("persist-credentials: false");
    // Later Witness/Sabotage artifacts and CI reruns update the same comment; unchanged numbers skip the write.
    expect(numbers).toContain("workflows: [CI, Witness, Sabotage]");
  });

  it("runs the script this repo has, on the artifacts the other workflows upload", () => {
    expect(numbers).toContain("node scripts/numbers-comment.mjs numbers-artifacts");
    expect(readFileSync("scripts/numbers-comment.mjs", "utf8")).toContain('"witness-block", "witness.json"');
    expect(witness).toContain("name: witness-block");
    expect(witness).toContain("pr/logs/witness/ci/witness.json");
    // Each workflow supplies only its own artifacts, and only completed runs count.
    expect(numbers).toContain("for workflow in ci.yml witness.yml sabotage.yml; do");
    expect(numbers).toContain("--pattern 'run-result-*' --pattern 'dogfood-scripted'");
    expect(numbers).toContain("--pattern 'witness-block' ||");
    expect(numbers).toContain("--pattern 'run-result-sabotage' ||");
    expect(numbers).not.toMatch(/--pattern 'run-result-\*' --pattern 'witness-block'/);
    expect(numbers).toContain("--status completed");
    expect(witness).toContain("rm -rf pr/logs/witness/ci/witness.json");
    expect(ci).toContain("name: run-result-ci");
    expect(ci).toContain("name: run-result-e2e-");
    expect(sabotage).toContain("name: run-result-sabotage");
  });
});

// The structure of the workflow files, parsed: a swapped branch or a dropped guard changes a value here.
describe("numbers workflow structure", () => {
  type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> };
  type Workflow = { permissions?: Record<string, string>; jobs: Record<string, { if?: string; "timeout-minutes"?: number; concurrency?: { group: string; "cancel-in-progress": boolean }; steps: Step[] }> };
  const load = (file: string) => loadYaml(readFileSync(file, "utf8")) as Workflow;
  const numbers = load(".github/workflows/numbers.yml");
  const steps = numbers.jobs.numbers.steps;
  const step = (id: string) => steps.find((s) => s.id === id) as Step;
  const pinned = /@[0-9a-f]{40}\b/;

  it("runs when CI, Witness or Sabotage completes", () => {
    const raw = loadYaml(readFileSync(".github/workflows/numbers.yml", "utf8")) as { on: { workflow_run: { workflows: string[]; types: string[] } } };
    expect(raw.on.workflow_run).toEqual({ workflows: ["CI", "Witness", "Sabotage"], types: ["completed"] });
    const order = steps.map((s) => s.id ?? s.name ?? s.uses);
    expect(order.indexOf("collect")).toBeLessThan(order.indexOf("pr"));
    expect(order.indexOf("pr")).toBeLessThan(steps.findIndex((s) => s.run?.includes("numbers-comment.mjs")));
  });

  it("has the permissions and guards of the write job, and nothing more", () => {
    expect(numbers.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "write", issues: "write" });
    const job = numbers.jobs.numbers;
    expect(job.if).toBe("github.event.workflow_run.event == 'pull_request'");
    expect(job["timeout-minutes"]).toBe(10);
    expect(job.concurrency).toEqual({ group: "numbers-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}", "cancel-in-progress": false });
    for (const s of steps) if (s.uses) expect(s.uses).toMatch(pinned);
    expect(steps.find((s) => s.uses?.startsWith("actions/setup-node"))?.with?.["node-version"]).toBe("24");
  });

  it("downloads each workflow's own artifacts, completed runs of this head only", () => {
    const run = (step("collect").run as string).replace(/^\s*#.*$/gm, "");
    expect(step("collect").env).toMatchObject({ GH_TOKEN: "${{ github.token }}", HEAD_SHA: "${{ github.event.workflow_run.head_sha }}" });
    expect(run).toContain("set -euo pipefail");
    expect(run).toContain("mkdir -p numbers-artifacts");
    expect(run).toContain("for workflow in ci.yml witness.yml sabotage.yml; do");
    expect(run).toContain('--commit "$HEAD_SHA" --event pull_request --status completed --limit 1');
    expect(run).toContain("databaseId");
    expect(run).toContain('echo "$workflow=$run_id" >> "$GITHUB_OUTPUT"');
    const [ciBranch, rest] = run.split(/\n\s*elif \[\[ "\$workflow" == sabotage\.yml \]\]; then\n/);
    const [sabotageBranch, witnessBranch] = rest.split(/\n\s*else\n/);
    expect(ciBranch).toContain("--pattern 'run-result-*'");
    expect(ciBranch).toContain("--pattern 'dogfood-scripted'");
    expect(ciBranch).not.toContain("witness-block");
    expect(sabotageBranch).toContain("--pattern 'run-result-sabotage'");
    expect(sabotageBranch).not.toContain("dogfood-scripted");
    expect(witnessBranch).toContain("--pattern 'witness-block'");
    expect(witnessBranch).not.toContain("run-result");
    expect(ciBranch).toMatch(/if \[\[ "\$workflow" == ci\.yml \]\]/);
    for (const branch of [ciBranch, sabotageBranch, witnessBranch]) {
      expect(branch).toContain("--dir numbers-artifacts");
      expect(branch.match(/\|\| true/g)).toHaveLength(1); // a missing artifact is not an error
    }
  });

  it("finds the PR of a fork by its commit, open PRs only, and writes only when it found one", () => {
    const pr = step("pr");
    expect(pr.env).toMatchObject({ HEAD_SHA: "${{ github.event.workflow_run.head_sha }}", FROM_RUN: "${{ github.event.workflow_run.pull_requests[0].number }}" });
    expect(pr.run).toContain('number="$FROM_RUN"');
    expect(pr.run).toContain('commits/$HEAD_SHA/pulls');
    expect(pr.run).toContain('select(.state == "open")');
    const write = steps.find((s) => s.run?.includes("scripts/numbers-comment.mjs")) as Step;
    expect(write.run).toBe("node scripts/numbers-comment.mjs numbers-artifacts");
    expect(write.if).toBe("steps.pr.outputs.number != ''");
    expect(write.env).toMatchObject({ PR_NUMBER: "${{ steps.pr.outputs.number }}", HEAD_SHA: "${{ github.event.workflow_run.head_sha }}" });
    expect(write.env?.RUN_URL).toContain("steps.collect.outputs['ci.yml']");
    expect(write.env?.RUN_URL).not.toContain("witness.yml");
    expect(write.env?.WITNESS_URL).toContain("steps.collect.outputs['witness.yml']");
    expect(write.env?.WITNESS_URL).not.toContain("ci.yml");
  });

  it("uploads the witness result even when the witness step fails, after that step ran", () => {
    const witness = load(".github/workflows/witness.yml");
    const list = Object.values(witness.jobs)[0].steps;
    const upload = list.findIndex((s) => s.with?.name === "witness-block");
    const ran = list.findIndex((s) => s.run?.includes("witness-from-pr.mjs"));
    expect(upload).toBeGreaterThan(-1);
    expect(ran).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(ran);
    expect(list[upload].if).toBe("always()");
    expect(list[upload].uses).toMatch(pinned);
    expect(list[upload].with).toMatchObject({ path: "pr/logs/witness/ci/witness.json", "if-no-files-found": "ignore" });
    // Before anything runs, a result file that came with the PR is removed.
    const drop = list.findIndex((s) => s.run?.includes("rm -rf pr/logs/witness/ci/witness.json"));
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(ran);
  });

  it("uploads the CI and sabotage results the numbers comment reads", () => {
    const ci = load(".github/workflows/ci.yml");
    const uploads = Object.values(ci.jobs).flatMap((job) => job.steps.filter((s) => String(s.with?.name ?? "").startsWith("run-result-")));
    expect(uploads.length).toBeGreaterThan(0);
    // Sabotage lives in its own workflow, off the review path; its result still shows in the comment.
    expect(Object.keys(ci.jobs)).not.toContain("sabotage");
    const sabotage = load(".github/workflows/sabotage.yml");
    const sabotageSteps = Object.values(sabotage.jobs)[0].steps;
    const ranAt = sabotageSteps.findIndex((s) => s.run?.includes("verify -- sabotage"));
    const uploadAt = sabotageSteps.findIndex((s) => s.with?.name === "run-result-sabotage");
    expect(uploadAt).toBeGreaterThan(ranAt);
    expect(ranAt).toBeGreaterThan(-1);
    // Every upload step uses the one pinned action version and keeps the files the comment reads.
    const allUploads = [...uploads, sabotageSteps[uploadAt]];
    const pins = new Set(allUploads.map((s) => s.uses));
    expect(pins.size).toBe(1);
    expect([...pins][0]).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    const sabotageUpload = sabotageSteps[uploadAt];
    expect(String(sabotageUpload?.with?.path).split("\n").map((line: string) => line.trim()).filter(Boolean)).toEqual(["logs/verify/*/run-result.json", "logs/verify/*/summary.json"]);
    expect(sabotageUpload?.with?.["retention-days"]).toBe(30);
    for (const s of allUploads) {
      expect(s.if).toBe("always()");
      expect(String(s.with?.path)).toContain("run-result.json");
    }
  });
});
