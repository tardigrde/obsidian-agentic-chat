#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the benchmark table. */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * Replay benchmark (BRAIN-44 P0). Each case in test/replay/cases.json is a
 * merged fix. The factory gets only the bug report, in a throwaway copy of the
 * fix's parent commit with no later history. It passes when the fix's behavior
 * tests (copied in after the run) pass: those that fail on an assertion before
 * the fix, not on a name only the real fix added. The worker and the scoring
 * run in bwrap: the home folder and this repository's checkouts are hidden, and
 * the scoring copy takes only the worker's src/.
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
// fails with a TypeError or ReferenceError, not an assertion: it tests names,
// not behavior. Only the first line of the test's first failure counts, so an
// assertion that mentions such a text stays a behavior failure.
const API_ERROR = /^(?:(?:TypeError|SyntaxError): .*(?:is not a function|is not a constructor|is not iterable|Cannot read properties of undefined|does not provide an export)|ReferenceError: .* is not defined)/;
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
    .filter((test) => !API_ERROR.test(errorHeader(test.failureMessages?.[0] ?? "")))
    .map(testName);
  // No report: the scoring itself crashed (bwrap, vitest), which is not a miss.
  return { ran: report != null, status, behaviorFailures };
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

/**
 * A worker that could not start: no exit code (a spawn error, not a timeout),
 * or a non-zero exit with no output, only a sandbox error, or no change to the
 * checkout (it crashed before it worked on the case). Exit 0 with no change
 * is a worker that gave up: a miss.
 */
export const isInfraFailure = (worker) =>
  !worker.timedOut &&
  (worker.exit === null ||
    (worker.exit !== 0 && (worker.changed === false || worker.log.trim() === "" || worker.log.trimStart().startsWith("bwrap:"))));

/** Did the worker change any file of the checkout? */
const changedFiles = (dir) => git(["status", "--porcelain", "--", ".", ":!node_modules"], dir) !== "";

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim(); // NOSONAR:S4036 -- git from PATH, a developer tool.
}

/**
 * A copy of the fix's parent in a new one-commit repository: no worktree link
 * and no later objects, so `git log` or `git show` cannot reveal the fix. The
 * folder name does not name the case. It shares this checkout's node_modules.
 */
function checkoutBefore(root, testCase) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "replay-"));
  const archive = spawnSync("git", ["archive", "--format=tar", `${testCase.merge}^`], { cwd: root, maxBuffer: 512 * 1024 * 1024 }); // NOSONAR:S4036 -- git from PATH.
  if (archive.status !== 0) throw new Error(`git archive ${testCase.merge}^ failed`);
  execFileSync("tar", ["-x", "-C", dir], { input: archive.stdout }); // NOSONAR:S4036 -- tar from PATH.
  git(["init", "--quiet"], dir);
  git(["add", "--all"], dir);
  git(["-c", "user.name=replay", "-c", "user.email=replay@localhost", "commit", "--quiet", "--no-verify", "-m", "before the fix"], dir);
  symlinkSync(realpathSync(path.join(root, "node_modules")), path.join(dir, "node_modules"), "dir");
  return dir;
}

/**
 * A fresh copy that takes only the worker's `src/`. Nothing else the worker
 * changed (test setup, node_modules, commits, the index) reaches the scoring.
 */
function scoringCopy(root, testCase, workerDir) {
  const fresh = checkoutBefore(root, testCase);
  rmSync(path.join(fresh, "src"), { recursive: true, force: true });
  if (existsSync(path.join(workerDir, "src"))) cpSync(path.join(workerDir, "src"), path.join(fresh, "src"), { recursive: true, verbatimSymlinks: true });
  return fresh;
}

/** Add the fix's tests from this repository and run them, in the sandbox. */
function acceptance(root, dir, testCase) {
  for (const file of testCase.tests) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), git(["show", `${testCase.merge}:${file}`], root) + "\n");
  }
  const report = path.join(dir, "replay-vitest.json");
  const command = [process.execPath, "node_modules/vitest/vitest.mjs", "run", "--reporter=json", `--outputFile=${report}`, ...testCase.tests];
  spawnSync("bwrap", sandboxArgs(sandbox(root, dir), command), { cwd: dir, encoding: "utf8", timeout: 10 * 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 }); // NOSONAR:S4036 -- bwrap from PATH.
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
    "Do not look up this bug or its fix on GitHub or the web.",
  ].join("\n");
}

/**
 * A sandbox for one case. opencode keeps its Go login in its data folder, so
 * that folder stays writable; its repository snapshots are hidden. Old opencode
 * sessions stay readable on purpose only (a SQLite query); the prompt forbids
 * looking the fix up. Claude transcripts and the rest of the home folder are
 * hidden.
 */
function sandbox(root, dir) {
  const home = os.homedir();
  const nodeBin = path.dirname(process.execPath);
  const opencodeData = path.join(home, ".local", "share", "opencode");
  return {
    dir,
    home,
    hide: [...checkouts(root), path.join(opencodeData, "repos")],
    expose: [path.join(home, ".opencode"), path.join(home, ".config", "opencode"), path.dirname(nodeBin), realpathSync(path.join(root, "node_modules"))],
    writable: [opencodeData, path.join(home, ".local", "state", "opencode"), path.join(home, ".cache", "opencode")],
    path: [nodeBin, path.join(home, ".opencode", "bin"), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
  };
}

/**
 * The bwrap arguments for one case. The filesystem is read-only and the home
 * folder and the `hide` paths are empty, except the `expose` paths (read-only)
 * and the `writable` ones; a `hide` path inside a writable one stays empty. The
 * case folder and a private /tmp are writable. The network is open, so the
 * environment is cleared (no host tokens or SSH agent) and host processes are
 * not visible.
 */
export function sandboxArgs({ dir, home, hide = [], expose = [], writable = [], path: searchPath }, command) {
  const readOnly = expose.flatMap((folder) => ["--ro-bind-try", folder, folder]);
  const readWrite = writable.flatMap((folder) => ["--bind-try", folder, folder]);
  // Mounts apply in order: a hidden checkout before the node_modules inside it
  // comes back; a hidden folder inside a writable one after that folder.
  const inside = (folder) => writable.some((parent) => folder.startsWith(`${parent}/`));
  const emptyFirst = hide.filter((folder) => !inside(folder)).flatMap((folder) => ["--tmpfs", folder]);
  const emptyLast = hide.filter(inside).flatMap((folder) => ["--tmpfs", folder]);
  return [
    "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc",
    // /tmp first, so a mount below it (a checkout's node_modules) stays visible.
    "--tmpfs", "/tmp", "--tmpfs", home, ...emptyFirst, ...readOnly, ...readWrite, ...emptyLast,
    "--bind", dir, dir,
    "--clearenv", "--setenv", "HOME", home, "--setenv", "LANG", "C.UTF-8",
    "--setenv", "PATH", searchPath ?? "/usr/local/bin:/usr/bin:/bin",
    "--chdir", dir, "--die-with-parent", "--", ...command,
  ];
}

/** Every checkout of this repository. */
function checkouts(root) {
  return git(["worktree", "list", "--porcelain"], root)
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function runWorker(root, dir, testCase, { model, timeoutMinutes }) {
  const started = Date.now();
  const command = ["opencode", "run", "--model", model, "--auto", "--archived", "--title", "replay", workerPrompt(testCase)];
  const result = spawnSync("bwrap", sandboxArgs(sandbox(root, dir), command), { // NOSONAR:S4036 -- bwrap from PATH, a developer tool.
    cwd: dir,
    encoding: "utf8",
    timeout: timeoutMinutes * 60_000,
    // SIGTERM stops bwrap but not the worker inside it; SIGKILL lets --die-with-parent end both.
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { exit: result.status, timedOut: result.error?.code === "ETIMEDOUT", seconds: Math.round((Date.now() - started) / 1000), log: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** No sandbox, no run: an unconfined worker can edit any checkout. */
function requireSandbox() {
  if (spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status !== 0) { // NOSONAR:S4036 -- bwrap from PATH.
    throw new Error("replay needs bwrap (bubblewrap) to keep the worker and its code in a sandbox");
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
  worker.changed = changedFiles(dir);
  writeFileSync(path.join(runDir, `worker-${testCase.pr}.log`), worker.log);
  const base = { pr: testCase.pr, class: testCase.class, valid: names.length > 0, seconds: worker.seconds, timedOut: worker.timedOut, exit: worker.exit };
  if (isInfraFailure(worker)) return { result: { ...base, infra: true, fixed: false }, line: `worker did not run (exit ${worker.exit}); not scored` };
  const scored = scoringCopy(root, testCase, dir);
  let after;
  try {
    after = acceptance(root, scored, testCase);
  } finally {
    rmSync(scored, { recursive: true, force: true });
  }
  if (!after.ran) return { result: { ...base, infra: true, fixed: false }, line: "scoring left no test report; not scored" };
  const passing = names.filter((name) => after.status[name] === "passed").length;
  const fixed = isFixed(after, names);
  return { result: { ...base, fixed, passing, of: names.length }, line: `${fixed ? "fixed" : "not fixed"} (${passing}/${names.length}, ${worker.seconds}s)` };
}

/** Validated behavior tests into the case list; an empty result keeps the saved list. */
export function mergeBehaviorTests(data, cases) {
  const byPr = new Map(cases.filter((testCase) => testCase.behaviorTests?.length > 0).map((testCase) => [testCase.pr, testCase.behaviorTests]));
  for (const testCase of data.cases) if (byPr.has(testCase.pr)) testCase.behaviorTests = byPr.get(testCase.pr);
  return data;
}

function writeBehaviorTests(root, cases) {
  const file = path.join(root, CASES_FILE);
  const data = mergeBehaviorTests(JSON.parse(readFileSync(file, "utf8")), cases);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** All cases, or the one `--case` names; a name with no case is an error, not an empty pass. */
export function selectCases(cases, pr) {
  if (pr === 0) return cases;
  const picked = cases.filter((testCase) => testCase.pr === pr);
  if (picked.length === 0) throw new Error(`no case #${pr} in ${CASES_FILE}`);
  return picked;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const validate = options.mode === "validate";
  const root = process.cwd();
  const cases = selectCases(loadCases(root), options.case);
  requireSandbox();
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
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (validate && options.write) writeBehaviorTests(root, cases);
  const summary = summarize(results);
  writeFileSync(path.join(runDir, "results.json"), `${JSON.stringify({ mode: options.mode, model: options.model, summary, results }, null, 2)}\n`);
  console.log(`replay ${options.mode}: ${JSON.stringify(summary)}\nresults: ${path.join(runDir, "results.json")}`);
  if (validate && summary.valid < summary.cases) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
