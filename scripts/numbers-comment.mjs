#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the comment or the dry-run result. */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * The sticky numbers comment (factory v4, W2). CI writes the test counts and the
 * witness evidence into ONE pull request comment, marked NUMBERS_MARKER, and
 * rewrites it on each push. No agent or human types a number that CI already has.
 *
 * The builder is a pure function. The CLI reads artifacts that an earlier
 * workflow run uploaded: it parses them as JSON data and never runs them.
 */

export const NUMBERS_MARKER = "<!-- agentic-chat:numbers -->";

const SHORT_SHA = 7;

/** The tier counts of one run result, like the `[verify] mode: ...; counts: ...` line. */
export function countsLine(result) {
  const tiers = Object.entries(result?.tiers ?? {})
    .filter(([, counts]) => (counts?.total ?? 0) > 0)
    .map(([tier, counts]) => `${tier} ${counts.passed ?? 0} passed, ${counts.failed ?? 0} failed, ${counts.skipped ?? 0} skipped`);
  return tiers.length > 0 ? tiers.join("; ") : "no test counts";
}

/** Text from a PR path or a check: one line, no HTML comment, so it cannot forge the marker or a verdict line. */
function inline(value) {
  return String(value ?? "").replaceAll(/\s+/g, " ").replaceAll("<!--", "&lt;!--").trim();
}

/** A code fence longer than any backtick run inside `text`, so the text cannot close it. */
function fenced(text) {
  // check-review-gate.mjs reads any "Verdict:" style line of a bot comment: a path with a newline must not forge one.
  const safe = text
    .replaceAll("<!--", "&lt;!--")
    .replaceAll(/^([\s*]*)(verdict|head|reviewer|patch|fast lane):/gim, "$1$2 :");
  const longest = Math.max(0, ...(safe.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [fence, safe, fence];
}

function cell(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll(/\r?\n/g, " ")
    .replaceAll("<!--", "&lt;!--");
}

/**
 * @param {object} input
 * @param {string} input.sha PR head the numbers belong to.
 * @param {{name: string, result: object|null}[]} input.jobs One entry per run-result.json found.
 * @param {{state: string, reason?: string, block?: string}|null} input.witness From the Witness job; null when it has not finished.
 * @param {string} [input.runUrl] The CI run that holds the artifacts.
 * @param {string} [input.witnessUrl] The Witness run.
 */
export function buildNumbersComment({ sha, jobs, witness, runUrl = "", witnessUrl = "" }) {
  const rows = [...jobs]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, result }) =>
      result
        ? `| ${cell(name)} | ${cell(result.mode)} | ${cell(result.verdict)} | ${cell(countsLine(result))} |`
        : `| ${cell(name)} | - | unreadable | - |`,
    );
  const lines = [
    NUMBERS_MARKER,
    `### CI numbers for \`${String(sha).slice(0, SHORT_SHA)}\``,
    "",
    "CI wrote this comment and rewrites it on each push. Do not type these numbers in the PR body.",
    "",
  ];
  if (rows.length > 0) {
    lines.push("| job | mode | verdict | counts |", "|---|---|---|---|", ...rows);
  } else {
    lines.push("No test run has finished at this head yet.");
  }
  lines.push("", "**Witness**");
  if (!witness) {
    lines.push("", "Not finished at this head yet.");
  } else {
    lines.push("", `${inline(witness.state)}${witness.reason ? `: ${inline(witness.reason)}` : ""}`);
    if (witness.block) lines.push("", ...fenced(String(witness.block)));
  }
  const links = [];
  if (runUrl) links.push(`[CI run and artifacts](${runUrl})`);
  if (witnessUrl) links.push(`[Witness run](${witnessUrl})`);
  if (links.length > 0) lines.push("", links.join(" | "));
  return `${lines.join("\n")}\n`;
}

/**
 * Every `run-result.json` under `dir`, named by its artifact folder. One CI job can run
 * `verify` several times and upload one result each, so a result also carries its lane.
 * A symlink is skipped: an artifact is data, and a link must not lead the reader out of it.
 */
export function readJobs(dir) {
  if (!existsSync(dir)) return [];
  const jobs = [];
  for (const entry of readdirSync(dir)) {
    const folder = path.join(dir, entry);
    if (!lstatSync(folder).isDirectory()) continue;
    for (const file of findFiles(folder, "run-result.json")) {
      let result = null;
      try {
        result = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        // A torn artifact shows as "unreadable", never as a pass.
      }
      jobs.push({ name: entry.replace(/^run-result-/, ""), result });
    }
  }
  return labelRuns(jobs);
}

/**
 * Two results of one job get their lane (and arguments) in the name; if that still leaves two alike
 * (the same command twice, or torn files), a number follows. So no two rows look alike.
 */
function labelRuns(jobs) {
  const count = (list) => {
    const seen = new Map();
    for (const { name } of list) seen.set(name, (seen.get(name) ?? 0) + 1);
    return seen;
  };
  const first = count(jobs);
  const labelled = jobs.map((job) => {
    if (first.get(job.name) === 1 || !job.result) return job;
    const args = Array.isArray(job.result.args) ? job.result.args.join(" ") : "";
    const lane = [job.result.lane, args].filter(Boolean).join(" ");
    return { ...job, name: lane ? `${job.name} (${lane})` : job.name };
  });
  const second = count(labelled);
  const index = new Map();
  return labelled.map((job) => {
    if (second.get(job.name) === 1) return job;
    const next = (index.get(job.name) ?? 0) + 1;
    index.set(job.name, next);
    return { ...job, name: `${job.name} #${next}` };
  });
}

function findFiles(dir, name) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) found.push(...findFiles(full, name));
    else if (entry === name) found.push(full);
  }
  return found;
}

function gh(args, input) {
  const result = spawnSync("gh", args, { encoding: "utf8", input }); // NOSONAR:S4036 -- gh from PATH, as in the other CI scripts.
  if (result.status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

/**
 * The sticky comment: it starts with the marker and a bot wrote it. A person quoting the
 * marker, or a verdict comment that mentions it, is never edited.
 */
export function isNumbersComment(comment) {
  return String(comment?.body ?? "").startsWith(NUMBERS_MARKER) && comment?.user?.type === "Bot";
}

/**
 * Is `sha` still the head of the PR? A run for an older push skips instead of writing stale numbers.
 * GitHub comments have no compare-and-swap, so the check is not atomic. numbers.yml runs one job per
 * branch at a time, which leaves only the moment between this check and the write; the next run repairs it.
 */
export function isHeadCurrent({ repo, pr, sha, run = gh }) {
  const head = run(["api", `repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"]).trim();
  return head === sha;
}

function readComments(run, repo, pr) {
  return JSON.parse(run(["api", "--paginate", "--slurp", `repos/${repo}/issues/${pr}/comments`]) || "[]").flat();
}

/** True when the sticky comment already carries the numbers for this head (write once per head). */
export function hasNumbersForHead(comments, sha) {
  const heading = `### CI numbers for \`${String(sha).slice(0, SHORT_SHA)}\``;
  return comments.some((comment) => isNumbersComment(comment) && String(comment.body ?? "").includes(heading));
}

/** Update the sticky comment, or create it. */
export function upsertComment({ repo, pr, body, run = gh, comments }) {
  const list = comments ?? readComments(run, repo, pr);
  const existing = list.find(isNumbersComment);
  const payload = JSON.stringify({ body });
  if (existing) {
    run(["api", "--method", "PATCH", `repos/${repo}/issues/comments/${existing.id}`, "--input", "-"], payload);
    return { action: "updated", id: existing.id };
  }
  run(["api", "--method", "POST", `repos/${repo}/issues/${pr}/comments`, "--input", "-"], payload);
  return { action: "created" };
}

/** The Witness job's result, or null when its artifact is not there (yet). A symlink is not followed. */
export function readWitness(dir) {
  const file = path.join(dir, "witness-block", "witness.json");
  if (!existsSync(file) || lstatSync(file).isSymbolicLink()) return null;
  // A link higher up (the witness-block folder itself) must not lead out of the artifact folder either.
  const root = realpathSync(dir);
  if (!realpathSync(file).startsWith(root + path.sep)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: "unreadable", reason: "the Witness job wrote a file CI could not parse" };
  }
}

/** The comment for the artifacts in `dir`; `env` supplies HEAD_SHA, RUN_URL and WITNESS_URL. */
export function renderFromDir(dir, env = process.env) {
  return buildNumbersComment({
    sha: env.HEAD_SHA ?? "unknown",
    jobs: readJobs(dir),
    witness: readWitness(dir),
    runUrl: env.RUN_URL ?? "",
    witnessUrl: env.WITNESS_URL ?? "",
  });
}

/** Write the comment unless the PR head moved on, or this head already has its numbers. */
export function publish({ dir, env = process.env, run = gh }) {
  const { GITHUB_REPOSITORY: repo, PR_NUMBER: pr, HEAD_SHA: sha } = env;
  if (!isHeadCurrent({ repo, pr, sha, run })) return { action: "skipped" };
  const comments = readComments(run, repo, pr);
  if (hasNumbersForHead(comments, sha)) return { action: "unchanged" };
  return upsertComment({ repo, pr, body: renderFromDir(dir, env), run, comments });
}

function main() {
  const [dir = "numbers-artifacts"] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  if (process.argv.includes("--dry-run")) {
    console.log(renderFromDir(dir));
    return;
  }
  const outcome = publish({ dir });
  if (outcome.action === "skipped") console.log("numbers: skipped, the PR head moved on; a newer run writes the numbers");
  else if (outcome.action === "unchanged") console.log("numbers: skipped, this head already has its numbers");
  else console.log(`numbers: comment ${outcome.action}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
