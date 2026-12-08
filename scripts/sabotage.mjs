#!/usr/bin/env node
/**
 * Sabotage: the measure of test trust (owner decision 2026-12-07).
 *
 *   npm run verify -- sabotage [--only id,id] [--diff <base>] [--update-baseline]
 *
 * The corpus in `test/sabotage/*.json` lists realistic bugs: one exact text
 * replacement in one `src/` file each. For every entry the runner applies the
 * bug in a scratch copy of the working tree, runs the unit suite, and records
 * whether a test failed ("caught") or not ("survived"). A failure that is only a
 * file that cannot load is "broken": the sabotage itself is wrong.
 *
 * Gate: an entry the baseline (`test/sabotage/baseline.json`) lists as caught
 * must stay caught, and every anchor must still match exactly once. A drop or a
 * stale anchor exits 1. `--update-baseline` writes the new caught set.
 *
 *   npm run verify -- sabotage --history 1.0.0..HEAD
 *
 * History mode replays real bugs instead: for each `fix` commit in the range it
 * reverses the commit's `src/` change on the current tree and runs the suite.
 * A fix whose reverse no longer applies is "stale". This is a tracked number
 * (owner target: 90% caught), not a gate.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const CORPUS_DIR = path.join("test", "sabotage");
export const BASELINE_FILE = path.join(CORPUS_DIR, "baseline.json");
/** This file's own test reads the corpus anchors, so every sabotage would "fail" it: never run it here. */
export const SELF_TEST = "test/tooling/verify-sabotage.test.ts";
const ID = /^[A-Z][A-Z0-9]*(-[a-z0-9]+)+$/;

/** Every entry of every corpus file, with the file it came from. */
export function loadCorpus(dir = CORPUS_DIR) {
  const entries = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json") && file !== "baseline.json").sort()) {
    const list = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    if (!Array.isArray(list)) throw new Error(`${name}: a corpus file is a JSON array`);
    for (const entry of list) entries.push({ ...entry, file: name });
  }
  return entries;
}

/** Problems with the corpus: shape, unique ids, and each anchor exactly once in its file. */
export function validateCorpus(entries, readSource) {
  const errors = [];
  const seen = new Set();
  for (const entry of entries) {
    const where = `${entry.file}: ${entry.id ?? "(no id)"}`;
    if (typeof entry.id !== "string" || !ID.test(entry.id)) errors.push(`${where}: id must look like AREA-short-name`);
    else if (seen.has(entry.id)) errors.push(`${where}: duplicate id`);
    else seen.add(entry.id);
    errors.push(...entryErrors(entry, readSource).map((problem) => `${where}: ${problem}`));
  }
  return errors;
}

/** Shape and anchor problems of one entry. */
function entryErrors(entry, readSource) {
  const errors = [];
  for (const key of ["bug", "path", "old", "new"]) {
    if (typeof entry[key] !== "string") errors.push(`"${key}" must be a string`);
  }
  if (typeof entry.claim !== "string") errors.push(`"claim" must name a claim id or NONE`);
  if (typeof entry.path !== "string" || typeof entry.old !== "string") return errors;
  if (!entry.path.startsWith("src/")) errors.push("path must be under src/");
  if (entry.old === entry.new) errors.push("old and new are the same");
  const text = readSource(entry.path);
  if (text === null) return [...errors, `${entry.path} does not exist`];
  const count = text.split(entry.old).length - 1;
  if (count !== 1) errors.push(`anchor matches ${count} times in ${entry.path} (must be 1)`);
  return errors;
}

/** Caught, survived, or broken, from one vitest JSON report. */
export function classify(report) {
  if (!report || !Array.isArray(report.testResults)) return "broken";
  let assertionFailures = 0;
  let loadFailures = 0;
  for (const file of report.testResults) {
    const failed = (file.assertionResults ?? []).filter((test) => test.status === "failed").length;
    assertionFailures += failed;
    if (file.status === "failed" && failed === 0) loadFailures += 1;
  }
  if (assertionFailures > 0) return "caught";
  return loadFailures > 0 ? "broken" : "survived";
}

/** Names of the failing tests in one report, for the log. */
export function failingTests(report) {
  const names = [];
  for (const file of report?.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      if (test.status === "failed") names.push(`${path.basename(file.name)} > ${test.fullName}`);
    }
  }
  return names;
}

/** Entries the baseline caught that now survive (or break): the gate. */
export function compareBaseline(results, baseline) {
  const caughtBefore = new Set(baseline?.caught ?? []);
  const dropped = results.filter((result) => caughtBefore.has(result.id) && result.outcome !== "caught").map((result) => result.id);
  const newlyCaught = results.filter((result) => !caughtBefore.has(result.id) && result.outcome === "caught").map((result) => result.id);
  return { dropped, newlyCaught };
}

/** Only the entries whose file the diff changed. */
export function selectForPaths(entries, changedPaths) {
  const changed = new Set(changedPaths);
  return entries.filter((entry) => changed.has(entry.path));
}

/** The catch rate line: the headline number of this measure. */
export function summaryLine(results) {
  const count = (outcome) => results.filter((result) => result.outcome === outcome).length;
  const caught = count("caught");
  const judged = caught + count("survived");
  const rate = judged === 0 ? 0 : Math.round((caught / judged) * 1000) / 10;
  return `sabotage: ${caught} caught, ${count("survived")} survived, ${count("broken")} broken; catch rate ${rate}%`;
}

/** Every git call of the runner. */
function gitRun(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8" }); // NOSONAR:S4036 -- git is the repository tool, resolved from PATH like the other scripts.
}

function git(args, cwd) {
  const result = gitRun(args, cwd);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

/** A scratch worktree at HEAD plus this tree's uncommitted and untracked files. */
function scratchCopy(root) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sabotage-"));
  git(["worktree", "add", "--detach", dir, "HEAD"], root);
  const changed = git(["ls-files", "--modified", "--others", "--exclude-standard"], root).split("\n").filter(Boolean);
  for (const file of changed) {
    const from = path.join(root, file);
    if (!existsSync(from)) continue;
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    copyFileSync(from, path.join(dir, file));
  }
  for (const file of git(["ls-files", "--deleted"], root).split("\n").filter(Boolean)) rmSync(path.join(dir, file), { force: true });
  symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
  // vitest's --exclude does not reach the configured projects: delete it from the copy.
  rmSync(path.join(dir, SELF_TEST), { force: true });
  return dir;
}

function runSuite(dir) {
  const out = path.join(dir, ".sabotage-report.json");
  rmSync(out, { force: true });
  spawnSync(path.join("node_modules", ".bin", "vitest"), ["run", "--project", "unit", "--project", "ui", "--bail=1", "--reporter=json", `--outputFile=${out}`], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "ignore", "ignore"],
    timeout: 15 * 60 * 1000,
  });
  return existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
}

/** `fix` commits in the range that changed src/, oldest first. */
export function fixCommits(logOutput) {
  return logOutput
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ...subject] = line.split(" ");
      return { sha, subject: subject.join(" ") };
    })
    .filter((commit) => /^fix[(:!]/.test(commit.subject))
    .reverse();
}

function runHistory(root, range) {
  const commits = fixCommits(git(["log", "--format=%h %s", range, "--", "src/"], root));
  const dir = scratchCopy(root);
  const results = [];
  try {
    controlRun(dir);
    for (const [index, commit] of commits.entries()) {
      const patch = git(["show", "--format=", commit.sha, "--", "src/"], root);
      const patchFile = path.join(dir, ".sabotage-history.patch");
      writeFileSync(patchFile, patch);
      const check = gitRun(["apply", "-R", "--check", patchFile], dir);
      let outcome = "stale";
      let failing = [];
      if (check.status === 0) {
        gitRun(["apply", "-R", patchFile], dir);
        try {
          const report = runSuite(dir);
          outcome = classify(report);
          failing = failingTests(report).slice(0, 5);
        } finally {
          gitRun(["apply", patchFile], dir);
        }
      }
      results.push({ id: commit.sha, subject: commit.subject, outcome, failing });
      console.log(`[${index + 1}/${commits.length}] ${outcome.padEnd(8)} ${commit.sha} ${commit.subject}`);
    }
  } finally {
    gitRun(["worktree", "remove", "--force", dir], root);
  }
  return results;
}

/**
 * The suite must be green without any sabotage, or every outcome is noise
 * (a red test would mark each bug "caught").
 */
function controlRun(dir) {
  const report = runSuite(dir);
  const total = (report?.testResults ?? []).reduce((sum, file) => sum + (file.assertionResults ?? []).length, 0);
  if (classify(report) !== "survived" || total === 0) {
    const failing = failingTests(report).slice(0, 10);
    throw new Error(`the suite is not green without sabotage (${total} tests). Fix it first:\n  ${failing.join("\n  ") || "no report"}`);
  }
  console.log(`control: ${total} tests green without sabotage`);
}

function readArg(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function stampedLogDir(root, prefix = "") {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logDir = path.join(root, "logs", "sabotage", `${prefix}${stamp}`);
  mkdirSync(logDir, { recursive: true });
  return logDir;
}

function historyMain(root, range) {
  const results = runHistory(root, range);
  const logDir = stampedLogDir(root, "history-");
  const line = `${summaryLine(results)}; ${results.filter((result) => result.outcome === "stale").length} stale`;
  writeFileSync(path.join(logDir, "result.json"), `${JSON.stringify({ range, line, results }, null, 2)}\n`);
  console.log(`\nhistory ${range}: ${line}\nreport: ${path.relative(root, logDir)}/result.json`);
}

/** Apply each entry in one scratch copy, after a green control run. */
function runEntries(root, entries) {
  const dir = scratchCopy(root);
  const results = [];
  try {
    controlRun(dir);
    for (const [index, entry] of entries.entries()) {
      const target = path.join(dir, entry.path);
      const original = readFileSync(target, "utf8");
      writeFileSync(target, original.replace(entry.old, () => entry.new));
      const started = Date.now();
      let report;
      try {
        report = runSuite(dir);
      } finally {
        writeFileSync(target, original);
      }
      const result = { id: entry.id, claim: entry.claim, outcome: classify(report), failing: failingTests(report).slice(0, 5), seconds: Math.round((Date.now() - started) / 1000) };
      results.push(result);
      console.log(`[${index + 1}/${entries.length}] ${result.outcome.padEnd(8)} ${entry.id} (${result.seconds}s)`);
    }
  } finally {
    gitRun(["worktree", "remove", "--force", dir], root);
  }
  return results;
}

function selectEntries(args, entries, root) {
  let selected = entries;
  const only = readArg(args, "--only");
  if (only) {
    const ids = new Set(only.split(","));
    selected = selected.filter((entry) => ids.has(entry.id));
  }
  const base = readArg(args, "--diff");
  if (base) selected = selectForPaths(selected, git(["diff", "--name-only", `${base}...HEAD`], root).split("\n").filter(Boolean));
  return selected;
}

function writeBaseline(baseline, results) {
  const caught = new Set(baseline.caught ?? []);
  for (const result of results) {
    if (result.outcome === "caught") caught.add(result.id);
    else caught.delete(result.id);
  }
  writeFileSync(BASELINE_FILE, `${JSON.stringify({ caught: [...caught].sort((a, b) => a.localeCompare(b)) }, null, 2)}\n`);
  console.log(`baseline updated: ${caught.size} caught`);
}

/** Exit code: 1 when the corpus is invalid or a caught entry now survives. */
function main() {
  const args = process.argv.slice(2);
  const root = process.cwd();
  const read = (file) => (existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : null);
  const corpus = loadCorpus();
  const errors = validateCorpus(corpus, read);
  if (errors.length > 0) {
    console.error(`sabotage corpus is stale or invalid:\n  ${errors.join("\n  ")}`);
    return 1;
  }
  const history = readArg(args, "--history");
  if (history) {
    historyMain(root, history);
    return 0;
  }
  const entries = selectEntries(args, corpus, root);
  if (entries.length === 0) {
    console.log("sabotage: no corpus entry touches this diff");
    return 0;
  }
  const baseline = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, "utf8")) : { caught: [] };
  const logDir = stampedLogDir(root);
  const results = runEntries(root, entries);
  const { dropped, newlyCaught } = compareBaseline(results, baseline);
  const line = summaryLine(results);
  writeFileSync(path.join(logDir, "result.json"), `${JSON.stringify({ line, dropped, newlyCaught, results }, null, 2)}\n`);
  console.log(`\n${line}`);
  for (const result of results.filter((item) => item.outcome !== "caught")) {
    const entry = entries.find((item) => item.id === result.id);
    console.log(`  ${result.outcome}: ${result.id} [${entry.claim}] ${entry.bug}`);
  }
  console.log(`report: ${path.relative(root, logDir)}/result.json`);
  if (args.includes("--update-baseline")) {
    writeBaseline(baseline, results);
    return 0;
  }
  if (newlyCaught.length > 0) console.log(`newly caught (run --update-baseline to keep them): ${newlyCaught.join(", ")}`);
  if (dropped.length > 0) {
    console.error(`FAIL: the baseline caught these, and now they survive: ${dropped.join(", ")}`);
    return 1;
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main();
}
