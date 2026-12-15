#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the decision and the witness output. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Run the witness declared in a pull request body.
 *
 * The body is untrusted input, so the parser accepts a test file and source
 * paths, never a shell command. CI supplies the base commit and the changed
 * files, so a PR cannot choose its own comparison point or hide a source change.
 */

const BLOCK_PATTERN = /<!--\s*witness\b([\s\S]*?)-->|```witness[ \t]*\r?\n([\s\S]*?)```/gi;
const BEHAVIOR_LABELS = new Set(["behavior", "witness"]);
const OPT_OUT_LABEL = "no-behavior-change";
const WITNESS_KINDS = new Set(["test", "removal"]);
/** A witness may revert production code (`src/`) or tooling (`scripts/`). */
const SOURCE_DIRECTORIES = ["src", "scripts"];

export function extractWitnessBlocks(body) {
  return [...String(body ?? "").matchAll(BLOCK_PATTERN)].map(
    (match) => match[1] ?? match[2] ?? "",
  );
}

/** The PR-body witness block for a passing `verify-witness` run. Generated, never typed. */
export function formatWitnessBlock({ testFile, sources }) {
  return ["<!-- witness", `test: ${testFile}`, ...sources.map((source) => `src: ${source}`), "-->"].join("\n");
}

/** `body` with every witness block replaced by `block` (appended when it has none). */
export function upsertWitnessBlock(body, block) {
  const text = String(body ?? "");
  let replaced = false;
  // A dropped block takes its own line break with it; other text stays as written.
  const next = text.replace(new RegExp(`(?:${BLOCK_PATTERN.source})(\\r?\\n)?`, "gi"), (_match, _comment, _fence, lineBreak) => {
    if (replaced) return "";
    replaced = true;
    return block + (lineBreak ?? "");
  });
  if (replaced) return next;
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function extractWitnessBlock(body) {
  const blocks = extractWitnessBlocks(body);
  return (
    blocks.find((block) => isFilled(parseWitnessBlock(block))) ??
    blocks[0] ??
    null
  );
}

export function parseWitnessBlock(block) {
  const spec = { kind: "test", testFile: null, sources: [], gone: [], absent: [], errors: [] };
  for (const rawLine of String(block ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator < 0) {
      spec.errors.push(`expected "key: value", got "${line}"`);
      continue;
    }
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^`|`$/g, "");
    switch (key) {
      case "test":
      case "test-file":
        if (spec.testFile && spec.testFile !== value) {
          spec.errors.push("name exactly one test file");
        }
        spec.testFile = value;
        break;
      case "src":
      case "source":
        spec.sources.push(value);
        break;
      case "base":
        // CI supplies the base so the PR cannot widen or narrow its own diff.
        break;
      case "kind":
        if (!WITNESS_KINDS.has(value.toLowerCase())) {
          spec.errors.push(`kind must be "test" or "removal", got "${value}"`);
        } else {
          spec.kind = value.toLowerCase();
        }
        break;
      case "gone":
        spec.gone.push(value);
        break;
      case "absent":
        if (value) spec.absent.push(value);
        else spec.errors.push("an `absent:` line needs the text that must be gone");
        break;
      default:
        spec.errors.push(`unknown key "${key}"`);
    }
  }
  return spec;
}

function normalizeRepoPath(value) {
  if (!value || path.isAbsolute(value)) return null;
  const normalized = value.replaceAll("\\", "/");
  if (normalized.split("/").includes("..")) return null;
  return normalized;
}

function isUnder(normalized, directories) {
  return directories.some((directory) => normalized.startsWith(`${directory}/`));
}

function isRepoFile(root, normalized) {
  const absolute = path.resolve(root, normalized);
  return existsSync(absolute) && statSync(absolute).isFile();
}

function validateTestWitness(spec, root, changed) {
  const errors = [];
  if (!spec.testFile) {
    errors.push("add one `test: test/...test.ts` line");
  } else {
    const testFile = normalizeRepoPath(spec.testFile);
    if (!testFile || !isUnder(testFile, ["test"]) || !isRepoFile(root, testFile)) {
      errors.push(`test file is missing or outside test/: ${spec.testFile}`);
    } else if (!testFile.endsWith(".ts")) {
      errors.push(`test file must be TypeScript: ${spec.testFile}`);
    }
  }
  if (spec.sources.length === 0) {
    errors.push("add at least one `src: src/...` (or `src: scripts/...`) line");
  }
  for (const source of spec.sources) {
    const normalized = normalizeRepoPath(source);
    // A source the PR deletes or moves is gone from the head checkout. The
    // verifier restores it from the base on the red side, so accept it when
    // the diff names it.
    const valid =
      normalized &&
      isUnder(normalized, SOURCE_DIRECTORIES) &&
      (isRepoFile(root, normalized) || changed.has(normalized));
    if (!valid) {
      errors.push(`source file is missing, outside src/ or scripts/, and not deleted by this PR: ${source}`);
    }
  }
  return errors;
}

function validateRemovalWitness(spec, root, changed) {
  const errors = [];
  if (spec.gone.length === 0 && spec.absent.length === 0) {
    errors.push("a removal witness needs at least one `gone: <path>` or `absent: <text>` line");
  }
  if (spec.testFile || spec.sources.length > 0) {
    errors.push("a removal witness takes `gone:` and `absent:` lines, not `test:` or `src:`");
  }
  for (const gone of spec.gone) {
    const normalized = normalizeRepoPath(gone);
    if (!normalized) {
      errors.push(`gone path must be relative to the repo: ${gone}`);
    } else if (isRepoFile(root, normalized)) {
      errors.push(`gone path still exists at the head: ${gone}`);
    } else if (!changed.has(normalized)) {
      errors.push(`gone path is not deleted by this PR: ${gone}`);
    }
  }
  return errors;
}

export function validateWitnessSpec(spec, root = process.cwd(), changedFiles = []) {
  const changed = new Set(changedFiles.map((file) => String(file).replaceAll("\\", "/")));
  const errors = [
    ...spec.errors,
    ...(spec.kind === "removal"
      ? validateRemovalWitness(spec, root, changed)
      : validateTestWitness(spec, root, changed)),
  ];
  return [...new Set(errors)];
}

function filledSpecs(body) {
  return extractWitnessBlocks(body)
    .map(parseWitnessBlock)
    .filter(isFilled);
}

function isFilled(spec) {
  return (
    spec.testFile ||
    spec.sources.length > 0 ||
    spec.gone.length > 0 ||
    spec.absent.length > 0 ||
    spec.errors.length > 0 ||
    spec.kind !== "test"
  );
}

function specSignature(spec) {
  const sorted = (values) => [...values].sort((a, b) => a.localeCompare(b));
  return JSON.stringify({
    kind: spec.kind,
    testFile: spec.testFile,
    sources: sorted(spec.sources),
    gone: sorted(spec.gone),
    absent: sorted(spec.absent),
  });
}

/** Changed or added test files that still exist at the head: the candidates for a computed witness. */
export function computedTests(changedFiles, root = process.cwd()) {
  return changedFiles
    .map((file) => String(file).replaceAll("\\", "/"))
    .filter((file) => /^test\/[^/].*\.test\.ts$/.test(file) && !file.includes("..") && isRepoFile(root, file))
    .slice(0, 8);
}

/**
 * Run the verifier for a computed witness: every changed src/ file reverted at once;
 * when that fails (a new module is gone, so the red run dies in the loader), retry one
 * source file at a time. The first PASS is the witness. `run(testFile, sources)` returns
 * the verifier's exit status.
 */
export function proveComputed({ tests, sources, run }) {
  const tried = [];
  for (const test of tests) {
    const groups = [sources, ...(sources.length > 1 ? sources.slice(0, 10).map((source) => [source]) : [])];
    for (const group of groups) {
      tried.push(`${test} / ${group.length === sources.length ? "all src" : group[0]}`);
      if (run(test, group) === 0) return { ok: true, test, sources: group, tried };
    }
  }
  return { ok: false, tried };
}

export function witnessDecision({ body, labels = [], root = process.cwd(), changedFiles = [] }) {
  const normalizedLabels = labels.map((label) => label.trim().toLowerCase()).filter(Boolean);
  const requiresWitness = normalizedLabels.some((label) => BEHAVIOR_LABELS.has(label));
  const optedOut = normalizedLabels.includes(OPT_OUT_LABEL);
  const changedSources = changedFiles
    .map((file) => String(file).replaceAll("\\", "/"))
    .filter((file) => file.startsWith("src/"));

  const specs = filledSpecs(body);
  const distinct = new Set(specs.map(specSignature));
  if (distinct.size > 1) {
    return {
      action: "fail",
      reason: "keep one witness block; this PR has several different blocks",
    };
  }
  const spec = specs[0] ?? null;

  if (!spec) {
    if (requiresWitness) {
      return {
        action: "fail",
        reason:
          "this PR has the behavior or witness label, so it needs a witness block in its body",
      };
    }
    if (changedSources.length > 0 && !optedOut) {
      // No block: compute the evidence from the diff (plan 4.8). The changed test files
      // are the witness candidates; the changed src/ files are what gets reverted.
      const tests = computedTests(changedFiles, root);
      if (tests.length > 0) return { action: "computed", tests, sources: changedSources };
      return {
        action: "fail",
        reason: `this PR changes ${changedSources[0]} plus ${Math.max(0, changedSources.length - 1)} other source file(s), so it needs a witness block or the ${OPT_OUT_LABEL} label`,
      };
    }
    if (changedSources.length > 0) {
      // The label is a claim. checkRefactor proves it, or the PR fails.
      return { action: "refactor", reason: `the ${OPT_OUT_LABEL} label claims no behavior change` };
    }
    return { action: "skip", reason: "no source change and no witness block" };
  }

  const errors = validateWitnessSpec(spec, root, changedFiles);
  if (errors.length > 0) return { action: "fail", reason: errors.join("; "), spec };
  return { action: spec.kind === "removal" ? "removal" : "run", spec };
}

function gitStatus(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8" }).status; // NOSONAR:S4036 -- git from PATH, as above.
}

/**
 * Prove a deletion: every `gone:` path existed at the base and is absent at
 * the head, and every `absent:` text (a command id, a setting key, a class
 * name) appears under src/ at the base and nowhere under src/ at the head.
 */
export function checkRemoval({ base, spec, cwd = process.cwd() }) {
  const results = [];
  for (const gone of spec.gone) {
    const atBase = gitStatus(["cat-file", "-e", `${base}:${gone}`], cwd) === 0;
    const atHead = gitStatus(["cat-file", "-e", `HEAD:${gone}`], cwd) === 0;
    results.push({
      check: `gone: ${gone}`,
      ok: atBase && !atHead,
      detail: !atBase ? "missing at the base, so the PR did not remove it" : atHead ? "still present at the head" : "present at the base, absent at the head",
    });
  }
  for (const text of spec.absent) {
    const grep = (ref) => gitStatus(["grep", "-q", "-F", "-e", text, ref, "--", "src"], cwd) === 0;
    const atBase = grep(base);
    const atHead = grep("HEAD");
    results.push({
      check: `absent: ${text}`,
      ok: atBase && !atHead,
      detail: !atBase ? "not found under src/ at the base, so it proves nothing" : atHead ? "still found under src/ at the head" : "found at the base, gone at the head",
    });
  }
  return { verdict: results.every((result) => result.ok) ? "PASS" : "FAIL", results };
}

/**
 * The only places a `no-behavior-change` PR may change. Anything else (build,
 * CI, runner, or test config, package files, styles) can change what is
 * built or which tests run, so neither route below would prove the label.
 */
function inLabelScope(file) {
  return /^(?:src|test|docs)\//.test(file) || /^[^/]+\.md$/.test(file);
}

/** Test bookkeeping that a new test file must touch; it asserts nothing. */
const TEST_BOOKKEEPING = new Set(["test/manifest.json"]);

function gitLines(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "buffer" }); // NOSONAR:S4036 -- git from PATH, as above.
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString("utf8")}`);
  return result.stdout.toString("utf8").split("\0").filter(Boolean);
}

/** The production bundle of the tree at `dir`, hashed. Uses the dependencies installed in `modulesFrom`. */
function productionBundleHash(dir, modulesFrom) {
  if (!existsSync(path.join(dir, "node_modules"))) {
    symlinkSync(path.join(modulesFrom, "node_modules"), path.join(dir, "node_modules"), "dir");
  }
  const outfile = path.join(dir, "witness-bundle.js");
  const result = spawnSync(process.execPath, ["scripts/build.mjs", "production"], {
    cwd: dir,
    env: { ...process.env, AGENTIC_CHAT_OUTFILE: outfile },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`production build failed in ${dir}: ${result.stderr || result.stdout}`);
  return createHash("sha256").update(readFileSync(outfile)).digest("hex");
}

/**
 * Prove a `no-behavior-change` label. It holds when the PR changes no existing
 * test (the required ci and e2e checks then run the old suite against the new
 * code), or when the production bundle is byte-identical to the base. A
 * refactor that edits old tests and changes the bundle needs a witness.
 */
export function checkRefactor({ base, cwd = process.cwd(), bundle }) {
  const changed = gitLines(["diff", "--name-only", "-z", "--no-renames", `${base}...HEAD`], cwd);
  const editedTests = gitLines(
    ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=MD", `${base}...HEAD`, "--", "test"],
    cwd,
  ).filter((file) => !TEST_BOOKKEEPING.has(file));
  const outside = changed.find((file) => !inLabelScope(file));
  if (outside) {
    return {
      verdict: "FAIL",
      route: "outside-scope",
      reason: `this PR changes ${outside}, outside src/, test/, docs/, and Markdown; it can change what is built or which tests run, so the label is not proven; add a witness block`,
    };
  }
  if (editedTests.length === 0) {
    return {
      verdict: "PASS",
      route: "tests-unchanged",
      reason: "no existing test changed, so the required ci and e2e checks run the old suite against the new code",
    };
  }
  const hash = bundle ?? ((dir) => productionBundleHash(dir, cwd));
  const scratch = mkdtempSync(path.join(os.tmpdir(), "witness-base-"));
  const baseTree = path.join(scratch, "base");
  try {
    // The fork point, like the three-dot diff above: commits that landed on
    // the base branch after the fork are not this PR's change.
    const forkPoint = gitLines(["merge-base", base, "HEAD"], cwd)[0].trim();
    gitLines(["worktree", "add", "--detach", baseTree, forkPoint], cwd);
    const baseHash = hash(baseTree);
    const headHash = hash(cwd);
    if (baseHash === headHash) {
      return {
        verdict: "PASS",
        route: "bundle-identical",
        reason: "the production bundle is byte-identical to the base",
      };
    }
    return {
      verdict: "FAIL",
      route: "bundle-changed",
      reason: `this PR edits existing tests (${editedTests[0]}${editedTests.length > 1 ? ` and ${editedTests.length - 1} more` : ""}) and changes the production bundle, so the label is not proven; add a witness block`,
    };
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", baseTree], { cwd }); // NOSONAR:S4036 -- git from PATH, as above.
    rmSync(scratch, { recursive: true, force: true });
  }
}

function changedFiles(base, cwd) {
  // -z and --no-renames keep non-ASCII names unquoted and show a move out of
  // src/ as a deletion plus an addition.
  const result = spawnSync(
    "git", // NOSONAR:S4036 -- git is the repository tool, resolved from PATH in CI.
    ["diff", "--name-only", "-z", "--no-renames", `${base}...HEAD`],
    { cwd, encoding: "buffer" },
  );
  if (result.status !== 0) return null;
  return result.stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
}

/**
 * The result for the sticky numbers comment (scripts/numbers-comment.mjs): CI
 * reads this file, so nobody types the witness result into the PR body.
 */
export function recordWitness(state, reason, block, dir = path.resolve("logs/witness/ci")) {
  mkdirSync(dir, { recursive: true });
  // The PR can carry its own file, a link or a folder at this path: replace it, never write through it.
  rmSync(path.join(dir, "witness.json"), { recursive: true, force: true });
  writeFileSync(path.join(dir, "witness.json"), `${JSON.stringify({ state, reason, ...(block ? { block } : {}) })}\n`);
}

function fail(message) {
  recordWitness("FAIL", message);
  console.error(`witness: invalid PR evidence (${message})`);
  console.error(
    [
      "",
      "Add this block to the PR body:",
      "<!-- witness",
      "test: test/example.test.ts",
      "src: src/example.ts",
      "-->",
      "",
      "A deletion can prove the entry point is gone instead:",
      "<!-- witness",
      "kind: removal",
      "gone: src/old-feature.ts",
      "absent: agentic-chat:old-command",
      "-->",
      "",
      `A pure refactor that changes src/ can use the "${OPT_OUT_LABEL}" label instead. CI proves it:`,
      "no existing test may change, or the production bundle must be byte-identical.",
    ].join("\n"),
  );
  process.exitCode = 1;
}

/** Record a crashed Witness job as FAIL (the sticky comment must not show "not finished"). Never throws. */
export function recordCrash(error, dir) {
  try {
    recordWitness("FAIL", `the witness job crashed: ${error instanceof Error ? error.message : String(error)}`, undefined, dir);
  } catch {
    // The record path itself is blocked: the first error is the one to show.
  }
}

/** Run the job; a crash is recorded as FAIL and then thrown again. */
export function guarded(job, dir) {
  try {
    job();
  } catch (error) {
    recordCrash(error, dir);
    throw error;
  }
}

function main() {
  guarded(run);
}

function run() {
  const labels = String(process.env.PR_LABELS ?? "")
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
  const base = process.env.BASE_SHA;
  const cwd = process.cwd();
  if (!base) {
    fail("BASE_SHA is missing; the workflow must supply the pull request base.");
    return;
  }
  const files = changedFiles(base, cwd);
  if (files === null) {
    fail(`could not diff ${base}...HEAD; the checkout must include the base commit.`);
    return;
  }
  const decision = witnessDecision({
    body: process.env.PR_BODY ?? "",
    labels,
    root: cwd,
    changedFiles: files,
  });

  if (decision.action === "refactor") {
    const refactor = checkRefactor({ base, cwd });
    console.log(`witness: ${OPT_OUT_LABEL} ${refactor.verdict} (${refactor.route}): ${refactor.reason}`);
    recordWitness(refactor.verdict, `${OPT_OUT_LABEL} (${refactor.route}): ${refactor.reason}`);
    process.exitCode = refactor.verdict === "PASS" ? 0 : 1;
    return;
  }
  if (decision.action === "skip") {
    console.log(`witness: skipped (${decision.reason})`);
    recordWitness("skipped", decision.reason);
    return;
  }
  if (decision.action === "fail") {
    fail(decision.reason);
    return;
  }
  if (decision.action === "removal") {
    const removal = checkRemoval({ base, spec: decision.spec, cwd });
    console.log(`witness: removal ${removal.verdict} against ${base}`);
    for (const result of removal.results) {
      console.log(`  ${result.ok ? "ok  " : "FAIL"} ${result.check} (${result.detail})`);
    }
    recordWitness(removal.verdict, removal.results.map((result) => `${result.check} (${result.detail})`).join("; "));
    process.exitCode = removal.verdict === "PASS" ? 0 : 1;
    return;
  }

  if (decision.action === "computed") {
    const verifier = fileURLToPath(new URL("./verify-witness.mjs", import.meta.url));
    const run = (testFile, sources) => {
      console.log(`witness: computed from the diff: ${testFile} with ${sources.length === decision.sources.length ? "every changed src/ file" : sources[0]} reverted against ${base}`);
      const reportDir = path.resolve("logs/witness/ci");
      const result = spawnSync(process.execPath, [verifier, "--base", base, "--test-file", testFile, ...sources.flatMap((source) => ["--src", source]), "--report-dir", reportDir], { stdio: "inherit" });
      return result.status ?? 1;
    };
    const proof = proveComputed({ tests: decision.tests, sources: decision.sources, run });
    if (proof.ok) {
      console.log(`witness: computed witness PASS (${proof.test}; reverted ${proof.sources.join(", ")})`);
      recordWitness("PASS", "computed from the diff", formatWitnessBlock({ testFile: proof.test, sources: proof.sources }));
      return;
    }
    fail(`no test fails when the changed src/ files are reverted (tried ${proof.tried.length} combination(s)); add a test that fails without your change, or a witness block in the PR body`);
    return;
  }

  const args = [
    // The verifier next to this script, not the one in cwd: CI runs both from
    // the trusted base checkout while cwd is the PR head being measured.
    fileURLToPath(new URL("./verify-witness.mjs", import.meta.url)),
    "--base",
    base,
    "--test-file",
    decision.spec.testFile,
    ...decision.spec.sources.flatMap((source) => ["--src", source]),
    "--report-dir",
    path.resolve("logs/witness/ci"),
  ];
  console.log(`witness: ${decision.spec.testFile} against ${base}`);
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
  recordWitness(
    process.exitCode === 0 ? "PASS" : "FAIL",
    "declared in the PR body",
    formatWitnessBlock({ testFile: decision.spec.testFile, sources: decision.spec.sources }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
