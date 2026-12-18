#!/usr/bin/env node
/* eslint-disable no-console -- CLI checker prints its findings. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scanRawComments } from "./lib/comments.mjs";

/**
 * Local Sonar gate: eslint-plugin-sonarjs over only the lines changed against
 * the merge base, like Sonar's "new code". `sonarjs/null-dereference` and
 * `sonarjs/function-return-type` are off in `config/eslint.sonar.mjs`.
 *
 * A comment that disables a rule (`eslint-disable...` or `NOSONAR`) on a
 * changed line must say why after `--` (or `:` for NOSONAR). A bare disable
 * fails.
 *
 *   node scripts/check-sonar.mjs [--base <ref>]
 */

const SOURCE_SCOPE = /^src\/.*\.ts$/;
const CHECKED_COMMENT_FILES = /\.(?:[cm]?[jt]sx?)$/;

/** Added line numbers per file from `git diff --unified=0` output. */
export function parseAddedLines(diff) {
  const changed = new Map();
  let file = null;
  let nextLine = 0;
  for (const raw of String(diff).split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = null;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      if (raw.startsWith("+++ /dev/null")) {
        file = null;
        continue;
      }
      const name = raw.slice(4).replace(/^b\//, "");
      file = name;
      if (!changed.has(file)) changed.set(file, new Set());
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      nextLine = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      changed.get(file).add(nextLine);
      nextLine += 1;
    } else if (raw.startsWith("-") && !raw.startsWith("---")) {
      // Deleted lines have no line number on the new side.
    } else if (raw.startsWith(" ")) {
      nextLine += 1;
    }
  }
  return changed;
}

/** ESLint JSON results, kept only for lines that changed (a fatal file error always shows). */
export function findingsOnChangedLines(results, changed, cwd = process.cwd()) {
  const findings = [];
  for (const result of results ?? []) {
    const file = path.relative(cwd, result.filePath ?? "").split(path.sep).join("/");
    const lines = changed.get(file);
    if (!lines) continue;
    for (const message of result.messages ?? []) {
      if (message.fatal === true || lines.has(message.line)) {
        findings.push({
          file,
          line: message.line ?? 1,
          ruleId: message.ruleId ?? "parse-error",
          message: message.message ?? "",
        });
      }
    }
  }
  return findings;
}

function directiveOf(raw) {
  const match = /^\s*(?:\/\/|\/\*)\s*(eslint-disable(?:-next-line|-line)?|NOSONAR)\b/.exec(raw);
  return match ? match[1] : null;
}

function hasReason(raw, directive) {
  const body = raw.replace(/^\s*(?:\/\/|\/\*)\s*/, "").replace(/\*\/\s*$/, "").trimEnd();
  if (directive === "NOSONAR") {
    const rest = body.slice("NOSONAR".length).replace(/^:[A-Za-z0-9_.-]+/, "").trimStart();
    return /^(?:--|-|:)\s*\S/.test(rest);
  }
  return /\s--\s*\S/.test(body);
}

/** Comments on changed lines that disable a rule without a reason. */
export function bareDisables(text, filePath, lines) {
  const found = [];
  for (const comment of scanRawComments(text, filePath)) {
    if (!lines.has(comment.line)) continue;
    const directive = directiveOf(comment.raw);
    if (directive && !hasReason(comment.raw, directive)) found.push({ file: filePath, line: comment.line, directive, raw: comment.raw });
  }
  return found;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); // NOSONAR:S4036 -- git is the repository tool.
}

function resolveBase(cwd, env = process.env) {
  let head;
  try {
    head = git(["rev-parse", "HEAD"], cwd).trim();
  } catch {
    return null;
  }
  for (const ref of ["origin/main", "main"]) {
    try {
      git(["rev-parse", "--verify", "--quiet", ref], cwd);
      const base = git(["merge-base", ref, "HEAD"], cwd).trim();
      if (base && !(env.GITHUB_EVENT_NAME === "push" && base === head)) return base;
    } catch {
      // Try the next base.
    }
  }
  try {
    git(["rev-parse", "--verify", "--quiet", "HEAD^"], cwd);
    return "HEAD^";
  } catch {
    return "HEAD";
  }
}

/** Changed lines since base: committed, staged, unstaged and untracked files. */
export function changedLines(cwd, base) {
  const map = parseAddedLines(git(["diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames", base], cwd));
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd).split("\n").filter(Boolean);
  for (const file of untracked) {
    const full = path.join(cwd, file);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, "utf8");
    const count = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    const lines = new Set();
    for (let line = 1; line <= count; line += 1) lines.add(line);
    map.set(file, lines);
  }
  return map;
}

function run() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node scripts/check-sonar.mjs [--base <ref>]\n\nLint only changed src/ lines with eslint-plugin-sonarjs; reject a bare rule disable.");
    return 0;
  }
  const baseIndex = args.indexOf("--base");
  const cwd = process.cwd();
  const base = baseIndex >= 0 ? args[baseIndex + 1] : resolveBase(cwd);
  if (!base) {
    console.log("sonar: PASS (no git history to compare)");
    return 0;
  }
  const changed = changedLines(cwd, base);
  const lintFiles = [...changed.keys()].filter((file) => SOURCE_SCOPE.test(file) && existsSync(path.join(cwd, file))).sort();
  let results = [];
  if (lintFiles.length > 0) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const eslint = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "eslint.cmd" : "eslint");
    const config = path.join(root, "config", "eslint.sonar.mjs");
    const child = spawnSync(eslint, ["-c", config, "--format", "json", ...lintFiles], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    if (child.error) {
      console.error(`sonar: cannot run eslint: ${child.error.message}`);
      return 1;
    }
    try {
      results = JSON.parse(child.stdout || "[]");
    } catch {
      console.error(`sonar: eslint wrote no JSON (exit ${child.status})\n${String(child.stderr || child.stdout).slice(0, 2000)}`);
      return 1;
    }
  }
  const findings = findingsOnChangedLines(results, changed, cwd);
  const bare = [];
  for (const [file, lines] of changed) {
    if (!CHECKED_COMMENT_FILES.test(file) || !existsSync(path.join(cwd, file))) continue;
    bare.push(...bareDisables(readFileSync(path.join(cwd, file), "utf8"), file, lines));
  }
  const totalLines = [...changed.values()].reduce((sum, lines) => sum + lines.size, 0);
  if (findings.length === 0 && bare.length === 0) {
    console.log(`sonar: PASS (${changed.size} changed file(s), ${totalLines} changed line(s))`);
    return 0;
  }
  console.error(`sonar: FAIL (${findings.length} finding(s), ${bare.length} bare disable(s) on changed lines)`);
  for (const finding of findings) console.error(`  ${finding.file}:${finding.line} ${finding.ruleId} ${finding.message}`);
  for (const item of bare) console.error(`  ${item.file}:${item.line} ${item.directive} needs a reason after --: ${item.raw.trim()}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = run();
