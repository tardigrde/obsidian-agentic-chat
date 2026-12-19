#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the stats table. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { foundBy as foundByLayer } from "./gate-report.mjs";

/**
 * Factory stats (BRAIN-44 P0): the measurement table, recomputed from GitHub
 * over a window of merged PRs (default the last 30, bot PRs excluded). Judge the
 * trend over windows, not single PRs.
 *
 *   npm run factory:stats [-- --prs 30 | --days 60] [--json]
 *
 * `--prs n` is the last n merged PRs; `--days n` is the PRs merged in the last n days.
 *
 * Owner turns and Claude tokens are not on GitHub: the table says so instead
 * of guessing.
 */

const VERDICT = /^Verdict:\s*(PASS\+NOTES|PASS|FAIL)\b/m;
/** `Found by:` layers that are gates before merge; chaos and user are after. */
const BEFORE_MERGE = new Set(["unit", "e2e", "ci", "review", "eval", "dogfood"]);

const median = (values) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

/**
 * @param {Array<{ number: number, title: string, body: string, comments: string[], ciRuns: Array<{ conclusion: string, seconds: number }> }>} prs
 */
export function summarize(prs) {
  const fixes = prs.filter((pr) => /^fix\b/i.test(pr.title));
  const foundBy = {};
  for (const pr of fixes) {
    const layer = foundByLayer(pr.body);
    if (layer) foundBy[layer] = (foundBy[layer] ?? 0) + 1;
  }
  const named = Object.values(foundBy).reduce((sum, count) => sum + count, 0);
  const beforeMerge = Object.entries(foundBy).filter(([layer]) => BEFORE_MERGE.has(layer)).reduce((sum, [, count]) => sum + count, 0);
  const verdicts = prs.map((pr) => pr.comments.filter((body) => VERDICT.test(body)).length);
  const runs = prs.map((pr) => pr.ciRuns.length);
  // The first green run of each PR: runs are sorted oldest first.
  const greenSeconds = prs.flatMap((pr) => pr.ciRuns.filter((run) => run.conclusion === "success").slice(0, 1).map((run) => run.seconds));
  return {
    window: prs.length,
    fixShare: prs.length > 0 ? fixes.length / prs.length : 0,
    foundBy,
    foundByNamed: named,
    fixes: fixes.length,
    gateCatchShare: named > 0 ? beforeMerge / named : null,
    ciRunsPerPr: median(runs),
    verdictsPerPr: median(verdicts),
    greenCiSeconds: median(greenSeconds),
  };
}

const pct = (value) => (value === null ? "n/a" : `${Math.round(value * 100)}%`);

/** Ember prices per million tokens (owner decision 2026-12-18): reasoning tokens count as output. */
export const EMBER_PRICES = { input: 0.07, output: 0.35, reasoning: 0.35, cacheRead: 0.002 };
const USAGE_LINE =
  /opencode-pr-review: usage: (\d+) steps, (\d+) input tokens, (\d+) output tokens, (\d+) reasoning tokens, (\d+) cache read, (\d+) cache write, (\d+)s/g;

/** Sum the action's `opencode-pr-review: usage:` lines in job logs (hunter + design). */
export function parseReviewerUsage(logText) {
  const totals = { steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, seconds: 0, lines: 0 };
  for (const match of String(logText ?? "").matchAll(USAGE_LINE)) {
    totals.steps += Number(match[1]);
    totals.input += Number(match[2]);
    totals.output += Number(match[3]);
    totals.reasoning += Number(match[4]);
    totals.cacheRead += Number(match[5]);
    totals.cacheWrite += Number(match[6]);
    totals.seconds += Number(match[7]);
    totals.lines += 1;
  }
  return totals;
}

/** Reviewer cost in USD from token counts, with reasoning counted as output. */
export function reviewerCost(usage, prices = EMBER_PRICES) {
  const input = usage?.input ?? 0;
  const output = usage?.output ?? 0;
  const reasoning = usage?.reasoning ?? 0;
  const cacheRead = usage?.cacheRead ?? 0;
  const cost = (input * prices.input + output * prices.output + reasoning * prices.reasoning + cacheRead * prices.cacheRead) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export const LEDGER_HEADER =
  "pr\treview_rounds\tci_minutes\treview_input_tokens\treview_output_tokens\treview_reasoning_tokens\treview_cache_read\treview_cost_usd\topen_to_merge_hours";

/** One ledger line per PR: rounds, CI minutes, reviewer tokens/cost, open->merge hours. */
export function ledgerRow(entry) {
  const usage = entry.usage ?? {};
  const cost = entry.cost ?? reviewerCost(usage);
  return [
    entry.pr,
    entry.rounds ?? 0,
    Number(entry.ciMinutes ?? 0).toFixed(1),
    usage.input ?? 0,
    usage.output ?? 0,
    usage.reasoning ?? 0,
    usage.cacheRead ?? 0,
    cost.toFixed(4),
    Number(entry.openToMergeHours ?? 0).toFixed(2),
  ].join("\t");
}

/** Replace the PR's line in a ledger TSV, or append it; the header is always first. */
export function upsertLedger(text, row) {
  const pr = String(row).split("\t")[0];
  const lines = String(text ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const body = lines.filter((line) => line !== LEDGER_HEADER && line.split("\t")[0] !== pr);
  body.push(row);
  return `${[LEDGER_HEADER, ...body].join("\n")}\n`;
}

function readArg(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function runText(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 }); // NOSONAR:S4036 -- the GitHub CLI.
}

function workflowRuns(route) {
  const pages = JSON.parse(runText(["api", "--paginate", "--slurp", route]));
  return pages.flatMap((page) => page.workflow_runs ?? []);
}

function jobMinutes(job) {
  if (!job?.started_at || !job?.completed_at || job.conclusion === "skipped") return 0;
  return Math.max(0, Date.parse(job.completed_at) - Date.parse(job.started_at)) / 60_000;
}

function reviewJobsForRun(runId) {
  const data = JSON.parse(runText(["api", `repos/{owner}/{repo}/actions/runs/${runId}/jobs?per_page=100`]));
  return (data.jobs ?? []).filter((job) => String(job.name ?? "").startsWith("review ("));
}

/** Reviewer usage and review job minutes for runs whose checkout ref is one of the PR's commits. */
function reviewerUsageForPr(shas, createdAt, mergedAt) {
  const from = Date.parse(createdAt) - 60_000;
  const until = Date.parse(mergedAt || new Date().toISOString()) + 300_000;
  const runs = workflowRuns("repos/{owner}/{repo}/actions/workflows/opencode-pr-review.yml/runs?per_page=100").filter((run) => {
    const at = Date.parse(run.created_at);
    return at >= from && at <= until;
  });
  const usage = { steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, seconds: 0, lines: 0 };
  let reviewMinutes = 0;
  const seenJobs = new Set();
  for (const run of runs) {
    for (const job of reviewJobsForRun(run.id)) {
      if (seenJobs.has(job.id)) continue;
      seenJobs.add(job.id);
      let log;
      try {
        log = runText(["api", "--allow-escape-sequences", `repos/{owner}/{repo}/actions/jobs/${job.id}/logs`]);
      } catch {
        continue;
      }
      const ref = /\bref:\s*([0-9a-f]{40})\b/.exec(log)?.[1];
      if (!ref || !shas.includes(ref)) continue;
      const parsed = parseReviewerUsage(log);
      for (const key of ["steps", "input", "output", "reasoning", "cacheRead", "cacheWrite", "seconds", "lines"]) usage[key] += parsed[key];
      reviewMinutes += jobMinutes(job);
    }
  }
  return { usage, reviewMinutes };
}

function ciMinutesForPr(shas) {
  let minutes = 0;
  const seenRuns = new Set();
  for (const sha of shas) {
    const runs = workflowRuns(`repos/{owner}/{repo}/actions/runs?head_sha=${sha}&event=pull_request&per_page=100`);
    for (const run of runs) {
      if (seenRuns.has(run.id)) continue;
      seenRuns.add(run.id);
      const data = JSON.parse(runText(["api", `repos/{owner}/{repo}/actions/runs/${run.id}/jobs?per_page=100`]));
      for (const job of data.jobs ?? []) minutes += jobMinutes(job);
    }
  }
  return minutes;
}

function ledgerEntryForPr(number) {
  const pr = JSON.parse(runText(["pr", "view", String(number), "--json", "number,createdAt,mergedAt,comments,commits"]));
  const shas = (pr.commits ?? []).map((commit) => commit.oid);
  const rounds = (pr.comments ?? []).filter((comment) => VERDICT.test(comment.body ?? "")).length;
  const { usage, reviewMinutes } = reviewerUsageForPr(shas, pr.createdAt, pr.mergedAt);
  const ciMinutes = ciMinutesForPr(shas) + reviewMinutes;
  const openToMergeHours = pr.mergedAt ? (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 3_600_000 : 0;
  return { pr: number, rounds, ciMinutes, usage, cost: reviewerCost(usage), openToMergeHours };
}

function runLedger(args) {
  const out = readArg(args, "--out") ?? path.join("logs", "factory-ledger.tsv");
  const prArg = readArg(args, "--pr");
  let numbers;
  if (prArg) numbers = [Number(prArg)];
  else {
    const hasWindow = args.some((arg) => ["--prs", "--days", "--window"].includes(arg));
    const window = hasWindow ? parseWindow(args) : { prs: 1 };
    numbers = fetchMerged(window).map((pr) => pr.number);
  }
  let text = "";
  try {
    text = readFileSync(out, "utf8");
  } catch {
    // First ledger line.
  }
  for (const number of numbers) {
    const entry = ledgerEntryForPr(number);
    const row = ledgerRow(entry);
    text = upsertLedger(text, row);
    console.log(row);
  }
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, text);
  console.log(`ledger: ${out}`);
}

export function formatTable(stats) {
  const foundBy = Object.entries(stats.foundBy).map(([layer, count]) => `${layer} ${count}`).join(", ") || "none named";
  return [
    `Factory stats: ${stats.window} merged PRs (bots excluded)`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Fix PRs (escape proxy) | ${pct(stats.fixShare)} (${stats.fixes}) |`,
    `| Found by (fix PRs with a line: ${stats.foundByNamed} of ${stats.fixes}) | ${foundBy} |`,
    `| Caught by a gate before merge (of fix PRs with a Found by line) | ${pct(stats.gateCatchShare)} |`,
    `| CI time of a green PR (median, ci workflow) | ${stats.greenCiSeconds ?? "n/a"} s |`,
    `| CI runs per PR (median) | ${stats.ciRunsPerPr ?? "n/a"} |`,
    `| Verdicts per PR (median) | ${stats.verdictsPerPr ?? "n/a"} |`,
    "| Owner turns per PR | not measured: not on GitHub (session transcripts) |",
    "| Claude tokens per PR | not measured yet |",
  ].join("\n");
}

function gh(args) {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })); // NOSONAR:S4036 -- the GitHub CLI.
}

/** `{ prs }` (the last n merged PRs) or `{ days }` (merged in the last n days) from the CLI arguments. */
export function parseWindow(args) {
  const read = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? Number(args[index + 1]) : undefined;
  };
  const days = read("--days");
  if (days !== undefined) return { days };
  return { prs: read("--prs") ?? read("--window") ?? 30 };
}

/** The PRs by people in a window, newest first: the last `prs` merged, or those merged in the last `days`. A bare number is `prs`. */
export function selectWindow(prs, window) {
  const spec = typeof window === "number" ? { prs: window } : window;
  const people = prs
    .filter((pr) => !pr.author?.is_bot && !/\[bot\]$|^app\//.test(pr.author?.login ?? ""))
    .sort((left, right) => String(right.mergedAt).localeCompare(String(left.mergedAt)));
  if (spec.days !== undefined) {
    const cutoff = (spec.now ?? Date.now()) - spec.days * 86_400_000;
    return people.filter((pr) => Date.parse(pr.mergedAt) >= cutoff);
  }
  return people.slice(0, spec.prs);
}

/** CI runs oldest first, with their duration. */
export function ciRunsOldestFirst(runs) {
  return [...runs]
    .sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)))
    .map((run) => ({ conclusion: run.conclusion, seconds: Math.round((Date.parse(run.updatedAt) - Date.parse(run.startedAt)) / 1000) }));
}

/** The CI runs of one PR: those on one of its commits (a branch name can be reused). */
export const ciRunsForPr = (runs, shas) => ciRunsOldestFirst(runs.filter((run) => shas.includes(run.headSha)));

/** `gh pr list` arguments for PRs merged on or after a day (search by merge date, not creation). */
export const mergedListArgs = (since, limit) => [
  "pr", "list", "--state", "merged", "--search", `merged:>=${since}`, "--limit", String(limit),
  "--json", "number,title,body,author,headRefName,comments,mergedAt",
];

function fetchMerged(window) {
  // By days: one list from that day. By PR count: widen the range until it holds n PRs after bot filtering.
  if (window.days !== undefined) {
    const since = new Date(Date.now() - window.days * 86_400_000).toISOString().slice(0, 10);
    return selectWindow(gh(mergedListArgs(since, 1000)), window);
  }
  for (let days = 30; ; days *= 2) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const merged = gh(mergedListArgs(since, 1000));
    if (selectWindow(merged, window).length >= window.prs || days >= 3650) return selectWindow(merged, window);
  }
}

function fetchPrs(window) {
  return fetchMerged(window).map((pr) => {
    // Per PR and paginated: asking for commits in the list query exceeds GitHub's node limit.
    const shas = execFileSync("gh", ["api", "--paginate", `repos/{owner}/{repo}/pulls/${pr.number}/commits?per_page=100`, "--jq", ".[].sha"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) // NOSONAR:S4036 -- the GitHub CLI.
      .split("\n")
      .filter(Boolean);
    const runs = gh(["run", "list", "--workflow", "ci.yml", "--branch", pr.headRefName, "--event", "pull_request", "--limit", "100", "--json", "headSha,conclusion,startedAt,updatedAt"]);
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      comments: (pr.comments ?? []).map((comment) => comment.body ?? ""),
      ciRuns: ciRunsForPr(runs, shas),
    };
  });
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--ledger")) {
    runLedger(args);
    return;
  }
  const stats = summarize(fetchPrs(parseWindow(args)));
  console.log(args.includes("--json") ? JSON.stringify(stats, null, 2) : formatTable(stats));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
