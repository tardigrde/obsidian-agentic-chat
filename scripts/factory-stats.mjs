#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the stats table. */
import { execFileSync } from "node:child_process";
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
  const stats = summarize(fetchPrs(parseWindow(args)));
  console.log(args.includes("--json") ? JSON.stringify(stats, null, 2) : formatTable(stats));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
