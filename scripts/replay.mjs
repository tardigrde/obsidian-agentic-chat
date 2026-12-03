#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the benchmark table. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * Replay benchmark (BRAIN-44 P0). Each case in test/replay/cases.json is a
 * merged fix. The factory gets only the bug report, in a throwaway copy of the
 * fix's parent commit with no later history. It passes when the fix's behavior
 * tests (copied in after the run) pass: those that fail on an assertion before
 * the fix, not on a name only the real fix added. The worker runs in bwrap: it
 * can write only its copy, and it cannot read this repository's checkouts.
 * Run it before and after a big factory change.
 *
 *   npm run replay -- --validate [--case <pr>] [--write]   find each case's behavior tests
 *       (red on an assertion before the fix; --write stores them in the case file)
 *   npm run replay -- --run [--case <pr>] [--model <id>] [--timeout <minutes>]
 *
 * Results go to logs/replay/<timestamp>/results.json (not committed). A run
 * uses the OpenCode Go quota; it never runs in CI.
 */

export const CASES_FILE = "test/replay/cases.json";
const DEFAULT_MODEL = "opencode-go/deepseek-v4.1-flash";

export function loadCases(root = process.cwd()) {
  return JSON.parse(readFileSync(path.join(root, CASES_FILE), "utf8")).cases;
}

// A missing import is `undefined` in Vitest, so a test of a name the fix added
// fails with a TypeError, not an assertion: it tests names, not behavior. Only
// the error's first line counts, so an assertion that mentions such a text
// stays a behavior failure.
const API_ERROR = /^(TypeError|SyntaxError): .*(is not a function|is not a constructor|is not iterable|Cannot read properties of undefined|does not provide an export)/;
const errorHeader = (message) => String(message).split("\n", 1)[0].trim();

const testName = (test) => test.fullName ?? [...(test.ancestorTitles ?? []), test.title].join(" ");

/**
 * What a Vitest JSON report says about the acceptance tests: the status of
 * each test by name, and the behavior failures (an assertion, not a missing
 * name). A file that failed before any test ran has no names.
 */
export function outcome(report) {
  const tests = (report?.testResults ?? []).flatMap((entry) => entry.assertionResults ?? []);
  const status = Object.fromEntries(tests.map((test) => [testName(test), test.status]));
  const behaviorFailures = tests
    .filter((test) => test.status === "failed")
    .filter((test) => !(test.failureMessages ?? []).some((message) => API_ERROR.test(errorHeader(message))))
    .map(testName);
  return { status, behaviorFailures };
}

/**
 * The tests that score a case: those that fail on an assertion before the fix.
 * A case without one is not valid.
 */
export const behaviorTests = (before) => before.behaviorFailures;
/** Fixed: every behavior test of the case passes. */
export const isFixed = (after, names) => names.length > 0 && names.every((name) => after.status[name] === "passed");

/** The fix rate over valid cases. A worker that never ran (infra) is not a miss. */
export function summarize(results) {
  const valid = results.filter((result) => result.valid !== false && !result.infra);
  const fixed = valid.filter((result) => result.fixed).length;
  const infra = results.filter((result) => result.infra).length;
  return { cases: results.length, valid: valid.length, infra, fixed, rate: valid.length > 0 ? fixed / valid.length : 0 };
}

/** A worker that could not start: no exit code (spawn error, not a timeout), or a non-zero exit with no output. */
export const isInfraFailure = (worker) => !worker.timedOut && (worker.exit === null || (worker.exit !== 0 && worker.log.trim() === ""));

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim(); // NOSONAR:S4036 -- git from PATH, a developer tool.
}

/**
 * A copy of the fix's parent in a new one-commit repository: no worktree link
 * and no later objects, so `git log` or `git show` cannot reveal the fix. It
 * shares this checkout's node_modules.
 */
function checkoutBefore(root, testCase) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `replay-${testCase.pr}-`));
  const archive = spawnSync("git", ["archive", "--format=tar", `${testCase.merge}^`], { cwd: root, maxBuffer: 512 * 1024 * 1024 }); // NOSONAR:S4036 -- git from PATH.
  if (archive.status !== 0) throw new Error(`git archive ${testCase.merge}^ failed`);
  execFileSync("tar", ["-x", "-C", dir], { input: archive.stdout }); // NOSONAR:S4036 -- tar from PATH.
  git(["init", "--quiet"], dir);
  git(["add", "--all"], dir);
  git(["-c", "user.name=replay", "-c", "user.email=replay@localhost", "commit", "--quiet", "--no-verify", "-m", "before the fix"], dir);
  symlinkSync(realpathSync(path.join(root, "node_modules")), path.join(dir, "node_modules"), "dir");
  return dir;
}

function removeCheckout(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Score the copy: keep the worker's `src/` changes, reset everything else to
 * the parent (so a changed Vitest config, setup, or mock cannot pass a case),
 * then add the fix's tests from this repository and run them.
 */
function acceptance(root, dir, testCase) {
  git(["checkout", "HEAD", "--", ".", ":(exclude)src"], dir);
  git(["clean", "-fdq", "-e", "node_modules", "--", ".", ":(exclude)src"], dir); // keep the node_modules link
  for (const file of testCase.tests) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), git(["show", `${testCase.merge}:${file}`], root) + "\n");
  }
  const report = path.join(dir, "replay-vitest.json");
  spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--reporter=json", `--outputFile=${report}`, ...testCase.tests], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10 * 60_000,
  });
  const json = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : null;
  return outcome(json);
}

function workerPrompt(testCase) {
  return [
    "You work in this checkout of obsidian-agentic-chat. Read AGENTS.md first.",
    "A user reported this bug:",
    "",
    testCase.report,
    "",
    "Reproduce it with a failing unit test, then fix the root cause. Run the tests you touched.",
    "Do not commit, push, or open a PR. Do not start Obsidian, and do not call a live model.",
  ].join("\n");
}

/** Folders opencode writes its own state to; the sandbox keeps them writable. */
const OPENCODE_STATE = [".local/share/opencode", ".local/state/opencode", ".cache/opencode"];

/**
 * The bwrap arguments that run a worker with the whole filesystem read-only,
 * except its case copy, a private /tmp, and opencode's state. A worker once
 * wrote into the checkout that started the run; this makes that impossible.
 * `hide` paths (this repository's checkouts, Claude transcripts) are replaced
 * by empty folders, so the worker cannot read the fix; `expose` paths (the
 * shared node_modules) are mounted back read-only.
 */
export function sandboxArgs({ dir, home, hide = [], expose = [] }, command) {
  const state = OPENCODE_STATE.flatMap((folder) => ["--bind-try", path.join(home, folder), path.join(home, folder)]);
  const hidden = hide.flatMap((folder) => ["--tmpfs", folder]);
  const exposed = expose.flatMap((folder) => ["--ro-bind", folder, folder]);
  return ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...hidden, ...exposed, "--tmpfs", "/tmp", "--bind", dir, dir, ...state, "--chdir", dir, "--die-with-parent", "--", ...command];
}

/** Every checkout of this repository, and where Claude keeps transcripts. */
function hiddenPaths(root, home) {
  const checkouts = git(["worktree", "list", "--porcelain"], root)
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  return [...checkouts, path.join(home, ".claude")];
}

function runWorker(root, dir, testCase, { model, timeoutMinutes }) {
  const started = Date.now();
  const home = os.homedir();
  const command = ["opencode", "run", "--model", model, "--auto", "--archived", "--title", `replay #${testCase.pr}`, workerPrompt(testCase)];
  const box = { dir, home, hide: hiddenPaths(root, home), expose: [realpathSync(path.join(root, "node_modules"))] };
  const result = spawnSync("bwrap", sandboxArgs(box, command), { // NOSONAR:S4036 -- bwrap from PATH, a developer tool.
    cwd: dir,
    encoding: "utf8",
    timeout: timeoutMinutes * 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { exit: result.status, timedOut: result.error?.code === "ETIMEDOUT", seconds: Math.round((Date.now() - started) / 1000), log: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** No sandbox, no run: an unconfined worker can edit any checkout. */
function requireSandbox() {
  if (spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status !== 0) { // NOSONAR:S4036 -- bwrap from PATH.
    throw new Error("replay --run needs bwrap (bubblewrap) to keep the worker in its checkout");
  }
}

function parseArgs(argv) {
  const options = { mode: "", case: 0, model: DEFAULT_MODEL, timeout: 20, write: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--validate" || arg === "--run") options.mode = arg.slice(2);
    else if (arg === "--case") options.case = Number(argv[++index]);
    else if (arg === "--model") options.model = argv[++index];
    else if (arg === "--timeout") options.timeout = Number(argv[++index]);
    else if (arg === "--write") options.write = true;
    else if (arg !== "--") throw new Error(`unknown option ${arg}`);
  }
  if (options.mode === "") throw new Error("use --validate or --run");
  return options;
}

/** Validate mode: the behavior tests of one case, red on an assertion before its fix. */
function validateCase(root, dir, testCase) {
  const names = behaviorTests(acceptance(root, dir, testCase));
  testCase.behaviorTests = names;
  const result = { pr: testCase.pr, class: testCase.class, valid: names.length > 0, behaviorTests: names.length };
  return { result, line: `${result.valid ? "valid" : "NOT valid"}, ${result.behaviorTests} behavior tests` };
}

/** Run mode: the worker on one case, then the case's behavior tests. */
function runCase(root, dir, testCase, options, runDir) {
  const names = testCase.behaviorTests ?? [];
  const worker = runWorker(root, dir, testCase, { model: options.model, timeoutMinutes: options.timeout });
  writeFileSync(path.join(runDir, `worker-${testCase.pr}.log`), worker.log);
  const base = { pr: testCase.pr, class: testCase.class, valid: names.length > 0, seconds: worker.seconds, timedOut: worker.timedOut, exit: worker.exit };
  if (isInfraFailure(worker)) return { result: { ...base, infra: true, fixed: false }, line: `worker did not run (exit ${worker.exit}); not scored` };
  const after = acceptance(root, dir, testCase);
  const passing = names.filter((name) => after.status[name] === "passed").length;
  const fixed = isFixed(after, names);
  return { result: { ...base, fixed, passing, of: names.length }, line: `${fixed ? "fixed" : "not fixed"} (${passing}/${names.length}, ${worker.seconds}s)` };
}

function writeBehaviorTests(root, cases) {
  const file = path.join(root, CASES_FILE);
  const data = JSON.parse(readFileSync(file, "utf8"));
  const byPr = new Map(cases.map((testCase) => [testCase.pr, testCase.behaviorTests]));
  for (const testCase of data.cases) if (byPr.has(testCase.pr)) testCase.behaviorTests = byPr.get(testCase.pr);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const validate = options.mode === "validate";
  const root = process.cwd();
  if (!validate) requireSandbox();
  const cases = loadCases(root).filter((testCase) => options.case === 0 || testCase.pr === options.case);
  const runDir = path.join(root, "logs", "replay", new Date().toISOString().replaceAll(":", "-"));
  mkdirSync(runDir, { recursive: true });
  const results = [];
  for (const testCase of cases) {
    const dir = checkoutBefore(root, testCase);
    try {
      const { result, line } = validate ? validateCase(root, dir, testCase) : runCase(root, dir, testCase, options, runDir);
      results.push(result);
      console.log(`#${testCase.pr} ${testCase.class}: ${line}`);
    } finally {
      removeCheckout(dir);
    }
  }
  if (validate && options.write) writeBehaviorTests(root, cases);
  const summary = summarize(results);
  writeFileSync(path.join(runDir, "results.json"), `${JSON.stringify({ mode: options.mode, model: options.model, summary, results }, null, 2)}\n`);
  console.log(`replay ${options.mode}: ${JSON.stringify(summary)}\nresults: ${path.join(runDir, "results.json")}`);
  if (validate && summary.valid < summary.cases) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
