#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the control line, each entry result and the summary. */
/**
 * Sabotage: the measure of test trust (owner decision 2026-12-07).
 *
 *   npm run verify -- sabotage [--only id,id] [--diff <base>] [--fixes] [--shard 1/6] [--update-baseline]
 *
 * The corpus in `test/sabotage/*.json` lists realistic bugs: one exact text
 * replacement in one `src/` file each. For every entry the runner applies the
 * bug in a scratch copy of the working tree, runs the tests related to that file
 * (`vitest related`, with bail on first failure), and records whether a test
 * failed ("caught") or not ("survived"). A failure that is only a file that
 * cannot load is "broken": the sabotage itself is wrong. An entry whose related
 * test set is empty falls back to the full unit suite and says so.
 *
 * Entries run in parallel, each worker in its own scratch copy. A control run
 * first proves the full suite is green without any bug.
 *
 * Gate: an entry the baseline (`test/sabotage/baseline.json`) lists as caught
 * must stay caught, and every anchor must still match exactly once. A drop or a
 * stale anchor exits 1. `--update-baseline` writes the new caught set.
 *
 * An entry may carry `"fix": "<short sha> (#<PR>)"`: a real past bug, brought back
 * on today's code. `--fixes` runs only those, and the report line prints the
 * real-bug rate apart from the invented one (testing v2, V1).
 */
import { spawn, spawnSync } from "node:child_process";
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
const ENTRY_TIMEOUT_MS = 15 * 60 * 1000;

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
  if (entry.fix !== undefined && typeof entry.fix !== "string") errors.push(`"fix" must be a string like "<sha> (#<PR>)"`);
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

/** A valid report that ran no test file: the related test set is empty, so run the full suite. */
export function emptyRelatedSet(report) {
  return Boolean(report) && Array.isArray(report.testResults) && report.testResults.length === 0;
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
  const rateOf = (group) => `${group.filter((result) => result.outcome === "caught").length}/${group.length} caught`;
  const real = results.filter((result) => result.fix);
  const invented = results.filter((result) => !result.fix);
  return `sabotage: ${caught} caught, ${count("survived")} survived, ${count("broken")} broken; catch rate ${rate}%; real bugs: ${rateOf(real)}; invented: ${rateOf(invented)}`;
}

/** One of `total` slices of the entries, as "index/total" (from 1), so parallel jobs share the corpus. */
export function selectShard(entries, shard) {
  const match = /^(\d+)\/(\d+)$/.exec(shard ?? "");
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!match || index < 1 || index > total) throw new Error(`--shard must look like 2/6, got: ${shard}`);
  return entries.filter((_, position) => position % total === index - 1);
}

/** Only the real-bug entries (those with a `fix` field). */
export function selectFixes(entries) {
  return entries.filter((entry) => typeof entry.fix === "string");
}

function cpuCount() {
  return typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
}

/** How many scratch workers run at once (SABOTAGE_WORKERS overrides, default 4 at most). */
export function workerCount(env = process.env) {
  const explicit = Number(env.SABOTAGE_WORKERS);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  return Math.max(1, Math.min(4, Math.floor(cpuCount() / 2)));
}

/** Vitest arguments for one scratch run: only tests related to `relatedPath`, or the full unit+ui suite. */
export function suiteArgs(relatedPath, out, maxWorkers) {
  const flags = ["--config", "config/vitest.config.ts", "--project", "unit", "--project", "ui", "--bail=1", "--reporter=json", `--outputFile=${out}`];
  if (!relatedPath) return ["run", ...flags];
  // With one scratch worker let vitest use all cores; with several, split the
  // cores instead of spawning 7 workers in each copy.
  return [
    "related",
    relatedPath,
    "--run",
    ...(maxWorkers ? [`--maxWorkers=${maxWorkers}`] : []),
    ...flags,
  ];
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

/** A scratch worktree at HEAD plus this tree's staged, unstaged, and untracked changes. */
export function scratchCopy(root) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sabotage-"));
  git(["worktree", "add", "--detach", dir, "HEAD"], root);
  // Against HEAD, so a staged change is in the copy too (`ls-files --modified` leaves it out).
  // `-z`: git quotes a name with other letters than ASCII without it.
  const changed = git(["diff", "-z", "--name-only", "--no-renames", "HEAD"], root).split("\0").filter(Boolean);
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"], root).split("\0").filter(Boolean);
  for (const file of [...changed, ...untracked]) {
    const from = path.join(root, file);
    if (!existsSync(from)) {
      rmSync(path.join(dir, file), { force: true });
      continue;
    }
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    copyFileSync(from, path.join(dir, file));
  }
  symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
  // vitest's --exclude does not reach the configured projects: delete it from the copy.
  rmSync(path.join(dir, SELF_TEST), { force: true });
  return dir;
}

function readReport(out) {
  if (!existsSync(out)) return null;
  try {
    return JSON.parse(readFileSync(out, "utf8"));
  } catch {
    return null;
  }
}

/** Run vitest in one scratch copy without blocking the event loop, so workers overlap. */
function runSuite(dir, relatedPath = null, maxWorkers = undefined) {
  const out = path.join(dir, ".sabotage-report.json");
  rmSync(out, { force: true });
  const bin = path.join("node_modules", ".bin", process.platform === "win32" ? "vitest.cmd" : "vitest");
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(readReport(out));
    };
    const child = spawn(bin, suiteArgs(relatedPath, out, maxWorkers), { cwd: dir, stdio: ["ignore", "ignore", "ignore"], shell: process.platform === "win32" });
    const timer = setTimeout(() => child.kill("SIGKILL"), ENTRY_TIMEOUT_MS);
    child.on("error", finish);
    child.on("close", finish);
  });
}

/**
 * The suite must be green without any sabotage, or every outcome is noise
 * (a red test would mark each bug "caught").
 */
async function controlRun(dir) {
  const report = await runSuite(dir);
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

function stampedLogDir(root) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logDir = path.join(root, "logs", "sabotage", stamp);
  mkdirSync(logDir, { recursive: true });
  return logDir;
}

/** Apply one entry in a worker copy, restore the file, and classify the result. */
async function runEntry(dir, entry, workers) {
  const target = path.join(dir, entry.path);
  const original = readFileSync(target, "utf8");
  writeFileSync(target, original.replace(entry.old, () => entry.new));
  const started = Date.now();
  let report;
  let fallback = false;
  try {
    report = await runSuite(dir, entry.path, workers > 1 ? Math.max(1, Math.floor(cpuCount() / workers)) : undefined);
    if (emptyRelatedSet(report)) {
      fallback = true;
      report = await runSuite(dir);
    }
  } finally {
    writeFileSync(target, original);
  }
  return {
    id: entry.id,
    fix: entry.fix,
    claim: entry.claim,
    outcome: classify(report),
    failing: failingTests(report).slice(0, 5),
    seconds: Math.round((Date.now() - started) / 1000),
    ...(fallback ? { fallback: "full-suite" } : {}),
  };
}

/** Apply each entry in its own worker scratch copy, in parallel, after a green control run. */
async function runEntries(root, entries) {
  const count = Math.max(1, Math.min(entries.length, workerCount()));
  const dirs = [];
  try {
    for (let index = 0; index < count; index += 1) dirs.push(scratchCopy(root));
    await controlRun(dirs[0]);
    const results = new Array(entries.length);
    let next = 0;
    let completed = 0;
    const worker = async (dir) => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= entries.length) return;
        const entry = entries[index];
        const result = await runEntry(dir, entry, count);
        results[index] = result;
        completed += 1;
        const note = result.fallback ? ", full suite: no related tests" : "";
        console.log(`[${completed}/${entries.length}] ${result.outcome.padEnd(8)} ${entry.id} (${result.seconds}s${note})`);
      }
    };
    await Promise.all(dirs.map(worker));
    return results;
  } finally {
    for (const dir of dirs) gitRun(["worktree", "remove", "--force", dir], root);
  }
}

function selectEntries(args, entries, root) {
  let selected = entries;
  const only = readArg(args, "--only");
  if (only) {
    const ids = new Set(only.split(","));
    selected = selected.filter((entry) => ids.has(entry.id));
  }
  if (args.includes("--fixes")) selected = selectFixes(selected);
  const base = readArg(args, "--diff");
  if (base) selected = selectForPaths(selected, git(["diff", "--name-only", `${base}...HEAD`], root).split("\n").filter(Boolean));
  if (args.includes("--shard")) selected = selectShard(selected, readArg(args, "--shard"));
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
async function main() {
  const args = process.argv.slice(2);
  const root = process.cwd();
  const read = (file) => (existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : null);
  const corpus = loadCorpus();
  const errors = validateCorpus(corpus, read);
  if (errors.length > 0) {
    console.error(`sabotage corpus is stale or invalid:\n  ${errors.join("\n  ")}`);
    return 1;
  }
  const entries = selectEntries(args, corpus, root);
  if (entries.length === 0) {
    console.log("sabotage: no corpus entry touches this diff");
    return 0;
  }
  const baseline = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, "utf8")) : { caught: [] };
  const logDir = stampedLogDir(root);
  const results = await runEntries(root, entries);
  const { dropped, newlyCaught } = compareBaseline(results, baseline);
  const line = summaryLine(results);
  writeFileSync(path.join(logDir, "result.json"), `${JSON.stringify({ line, dropped, newlyCaught, results }, null, 2)}\n`);
  console.log(`\n${line}`);
  for (const result of results.filter((item) => item.outcome !== "caught")) {
    const entry = entries.find((item) => item.id === result.id);
    console.log(`  ${result.outcome}: ${result.id} [${entry.claim}] ${entry.bug}`);
  }
  const fallbacks = results.filter((result) => result.fallback);
  if (fallbacks.length > 0) console.log(`  full suite fallback (no related tests): ${fallbacks.map((result) => result.id).join(", ")}`);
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
  process.exitCode = await main();
}
