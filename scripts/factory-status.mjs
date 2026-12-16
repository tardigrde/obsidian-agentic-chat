#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the status table. */
import { execFileSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * Factory status (Factory v3, plan 4.5): "how is the merge train?". For each open
 * PR: the required checks, the verdict state, open review threads, auto-merge,
 * and who must act next.
 *
 *   npm run factory:status
 */

export const REQUIRED = ["ci", "e2e", "witness", "review", "review/verdict"];

/** `pass`, `fail`, `pending`, or `missing` for one check name in a statusCheckRollup. */
export function checkState(rollup, name) {
  const entries = (rollup ?? []).filter((entry) => (entry.name ?? entry.context) === name);
  if (entries.length === 0) return "missing";
  const states = entries.map((entry) => {
    const value = String(entry.conclusion ?? entry.state ?? entry.status ?? "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(value)) return "pass";
    if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(value)) return "fail";
    return "pending";
  });
  if (states.includes("fail")) return "fail";
  if (states.includes("pending")) return "pending";
  return "pass";
}

/** The row for one PR and the party that must act. */
export function describePr(pr) {
  const checks = Object.fromEntries(REQUIRED.map((name) => [name, checkState(pr.statusCheckRollup, name)]));
  const failed = REQUIRED.filter((name) => checks[name] === "fail");
  const waiting = REQUIRED.filter((name) => checks[name] === "pending" || checks[name] === "missing");
  const threads = pr.unresolvedThreads ?? 0;
  let next;
  if (pr.isDraft) next = "author: mark ready when the fast checks pass";
  else if (failed.length > 0) next = `author: fix ${failed.join(", ")}`;
  else if (["pending", "missing"].includes(checks["review/verdict"]) && waiting.every((name) => name.startsWith("review"))) next = `reviewer: no verdict yet; it starts after green CI, or run: gh workflow run opencode-pr-review.yml -f pr=${pr.number}`;
  else if (waiting.length > 0) next = `CI: waiting for ${waiting.join(", ")}`;
  else if (threads > 0) next = `author: answer and resolve ${threads} review thread(s)`;
  else if (pr.autoMergeRequest) next = "GitHub: merges by itself (auto-merge on)";
  else next = "author: merge, or set auto-merge";
  return { number: pr.number, title: pr.title, checks, threads, autoMerge: Boolean(pr.autoMergeRequest), next };
}

const mark = { pass: "ok", fail: "RED", pending: "...", missing: "-" };

export function formatStatus(prs) {
  if (prs.length === 0) return "No open pull requests.";
  const rows = prs.map(describePr);
  return [
    `Factory status: ${rows.length} open PR(s)`,
    "",
    `| PR | ${REQUIRED.join(" | ")} | threads | auto-merge | next |`,
    `|---|${REQUIRED.map(() => "---").join("|")}|---|---|---|`,
    ...rows.map((row) => `| #${row.number} ${row.title.slice(0, 40)} | ${REQUIRED.map((name) => mark[row.checks[name]]).join(" | ")} | ${row.threads} | ${row.autoMerge ? "on" : "off"} | ${row.next} |`),
  ].join("\n");
}

function gh(args) {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })); // NOSONAR:S4036 -- the GitHub CLI.
}

function openPrs() {
  const prs = gh(["pr", "list", "--state", "open", "--limit", "50", "--json", "number,title,isDraft,autoMergeRequest,statusCheckRollup"]);
  const query = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:50){nodes{number reviewThreads(first:100){nodes{isResolved}}}}}}';
  const repo = gh(["repo", "view", "--json", "owner,name"]);
  const threads = gh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${repo.owner.login}`, "-f", `name=${repo.name}`]);
  const open = new Map(threads.data.repository.pullRequests.nodes.map((node) => [node.number, node.reviewThreads.nodes.filter((thread) => !thread.isResolved).length]));
  return prs.map((pr) => ({ ...pr, unresolvedThreads: open.get(pr.number) ?? 0 }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(formatStatus(openPrs()));
