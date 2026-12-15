#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the comment or the dry-run result. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

function cell(value) {
  return String(value ?? "").replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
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
    lines.push("", `${witness.state}${witness.reason ? `: ${witness.reason}` : ""}`);
    if (witness.block) lines.push("", "```", witness.block, "```");
  }
  const links = [];
  if (runUrl) links.push(`[CI run and artifacts](${runUrl})`);
  if (witnessUrl) links.push(`[Witness run](${witnessUrl})`);
  if (links.length > 0) lines.push("", links.join(" | "));
  return `${lines.join("\n")}\n`;
}

/** Every `run-result.json` under `dir`, named by its parent artifact folder. */
export function readJobs(dir) {
  if (!existsSync(dir)) return [];
  const jobs = [];
  for (const entry of readdirSync(dir)) {
    const folder = path.join(dir, entry);
    if (!statSync(folder).isDirectory()) continue;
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
  return jobs;
}

function findFiles(dir, name) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...findFiles(full, name));
    else if (entry === name) found.push(full);
  }
  return found;
}

function gh(args, input) {
  const result = spawnSync("gh", args, { encoding: "utf8", input }); // NOSONAR:S4036 -- gh from PATH, as in the other CI scripts.
  if (result.status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

/** Update the comment that carries the marker, or create it. */
export function upsertComment({ repo, pr, body, run = gh }) {
  const comments = JSON.parse(
    run(["api", "--paginate", "--slurp", `repos/${repo}/issues/${pr}/comments`]) || "[]",
  ).flat();
  const existing = comments.find((comment) => String(comment.body ?? "").includes(NUMBERS_MARKER));
  const payload = JSON.stringify({ body });
  if (existing) {
    run(["api", "--method", "PATCH", `repos/${repo}/issues/comments/${existing.id}`, "--input", "-"], payload);
    return { action: "updated", id: existing.id };
  }
  run(["api", "--method", "POST", `repos/${repo}/issues/${pr}/comments`, "--input", "-"], payload);
  return { action: "created" };
}

function readWitness(dir) {
  const file = path.join(dir, "witness-block", "witness.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: "unreadable", reason: "the Witness job wrote a file CI could not parse" };
  }
}

function main() {
  const [dir = "numbers-artifacts"] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const dryRun = process.argv.includes("--dry-run");
  const body = buildNumbersComment({
    sha: process.env.HEAD_SHA ?? "unknown",
    jobs: readJobs(dir),
    witness: readWitness(dir),
    runUrl: process.env.RUN_URL ?? "",
    witnessUrl: process.env.WITNESS_URL ?? "",
  });
  if (dryRun) {
    console.log(body);
    return;
  }
  const outcome = upsertComment({ repo: process.env.GITHUB_REPOSITORY, pr: process.env.PR_NUMBER, body });
  console.log(`numbers: comment ${outcome.action}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
