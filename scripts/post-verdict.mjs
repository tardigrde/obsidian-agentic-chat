#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints progress to the job log. */
/**
 * Turns the bug hunter's findings into the verdict that the `review` gate reads.
 * Run by the `verdict` job of `.github/workflows/opencode-pr-review.yml`, from
 * `main`. It posts one verdict comment and the `review/verdict` status. The
 * inline threads come from the review action itself. The design reviewer never
 * reaches this script, so it cannot block a merge.
 *
 * Env: PR_NUMBER HEAD_SHA GH_TOKEN GITHUB_REPOSITORY PR_DIR FINDINGS_FILE
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { isCiReviewer, parseVerdict, readNameOnly, readPatchId, touchesSrcFiles } from "./check-review-gate.mjs";
import { renderVerdict, validateReview } from "./verdict.mjs";

export const STATUS_CONTEXT = "review/verdict";
export const REVIEWER_PREFIX = "agent-review";

/** What the bot says when the review did not finish. Fixed text only: the reviewer's output is PR-controlled and the gate trusts this bot. */
export const FAILURES = {
  ci: "ci, e2e or witness is not green at this head",
  nothing: "the bug hunter wrote no findings file",
  skipped: "the bug hunter skipped this head",
  incomplete: "the bug hunter's run was incomplete",
};
export function failureComment(kind) {
  return `Agent review did not finish: ${FAILURES[kind] ?? "an error"}. See the job log of the OpenCode PR review run; run it again after a fix.\n`;
}

const PERMISSIVE_PATTERNS = [
  /\b(?:without|no)\s+(?:asking|approval|consent|permission)\b/i, // NOSONAR:S5843 -- exact pattern from pinned opencode-pr-review v1.6.0 blocking classifier.
  /\bunapproved\b/i,
  /\b(?:bypass(?:es|ed|ing)?|skip(?:s|ped|ping)?|ignores?|clears?|drops?|omits?)\s+(?:\w+\s+){0,3}(?:approval|permission|guard|check|deny|allow|policy|card|prompt|ignored?[- ]paths?|web access)\b/i, // NOSONAR:S5843 -- exact pattern from pinned opencode-pr-review v1.6.0 blocking classifier.
  /\b(?:approval|permission|deny|allow|policy|card|ignored?[- ]paths?|web access)\b.*\b(?:bypass\w*|skipped|cleared|dropped|ignored|not required|never shown|absent|disabled)\b/i, // NOSONAR:S5843 -- pinned v1.6.0 classifier plus existing disabled coverage (P7 review).
  /\b(?:more permissive|asks? less|never asks|auto-?(?:approve|allow)|always allow)\b/i, // NOSONAR:S5843 -- exact pattern from pinned opencode-pr-review v1.6.0 blocking classifier.
  /\bweb access\b.*\b(?:off|disabled)\b.*\b(?:loads?|fetches?|requests?)\b/i,
  /\b(?:secret|credential|password|api[- ]?key|oauth|bearer|auth|access|refresh|session|token)\b.*\b(?:leaks?|leaked|leaking|expos(?:e|es|ed|ing)|log(?:s|ged|ging)?|print(?:s|ed|ing)?|sent|saved|stored|data\.json|plaintext|wrong|outside|unredacted|resurrect\w*|permissive|bypass\w*)\b/i, // NOSONAR:S5843 -- exact pattern from pinned opencode-pr-review v1.6.0 blocking classifier.
  /\b(?:leak(?:s|ed|ing)?|expos(?:e|es|ed|ing)|log(?:s|ged|ging)?)\s+(?:a |the )?(?:\w+\s+){0,2}(?:secret|credential|password|token|api[- ]?key)\b/i, // NOSONAR:S5843 -- exact pattern from pinned opencode-pr-review v1.6.0 blocking classifier.
  /\b(?:writ(?:e|es|ing|ten)?|edit(?:s|ed|ing)?|delet(?:e|es|ed|ing|ion)?|renam(?:e|es|ed|ing)?|trash(?:es|ed|ing)?|overwrit(?:e|es|ing|ten)?|modif(?:y|ies|ied|ying|ication|ications)?)\b.*\b(?:without (?:asking|approval)|unapproved|bypass\w*|outside (?:the )?(?:vault|guard|ignore)|ignored?[- ]paths?|wrong (?:target|file|folder)|overwrit\w*)\b/i, // NOSONAR:S5843 -- pinned v1.6.0 classifier plus base-form modify/write coverage (P7 review).
  /\b(?:writ(?:e|es|ing|ten)?|edit(?:s|ed|ing)?|delet(?:e|es|ed|ing|ion)?|renam(?:e|es|ed|ing)?|trash(?:es|ed|ing)?|modif(?:y|ies|ied|ying|ication|ications)?)\s+(?:(?:to|into|a|an|the|all|existing)\s+){0,3}(?:vault|notes?|files?|folders?)\b/i, // NOSONAR:S5843 -- pinned v1.6.0 classifier plus base-form modify coverage (P7 review).
];

/** True for a finding that makes an approval, token, secret or vault write more permissive; a new one never defers. */
export function makesAccessMorePermissive(finding) {
  const text = `${finding?.title ?? ""} ${finding?.problem ?? ""}`;
  if (/^\s*\[old\]/i.test(finding?.problem ?? "")) return false;
  return PERMISSIVE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The verdict input from a findings file of tardigrde/opencode-pr-review.
 * Returns `{ failure }` when the run proves nothing. Only proven findings count;
 * an unproven one stays an inline comment. A proven, new, `high` one blocks,
 * and so does any proven finding that makes access, a token, a secret or a
 * vault write more permissive.
 */
export function reviewFromFindings(data) {
  if (!data || !Array.isArray(data.findings)) return { failure: "nothing" };
  if (data.skipped) return { failure: "skipped" };
  if (data.stopReason === "timeout" || data.stopReason === "error") return { failure: "incomplete" };
  const findings = data.findings
    .filter((finding) => finding?.proof)
    .map((finding) => ({
      source: "own",
      file: finding.path,
      line: finding.line,
      claim: finding.title,
      status: "confirmed",
      blocks:
        (finding.severity === "high" && !/^\s*\[old\]/i.test(finding.problem ?? "")) || makesAccessMorePermissive(finding),
      command: finding.proof.command,
      output: finding.proof.output,
    }));
  return {
    review: {
      behaviorChange: "not assessed by the bug hunter",
      witness: data.stopReason === "step-limit" ? "CI witness job; the hunter reached its step limit" : "CI witness job",
      findings,
    },
  };
}

/** The first verdict the CI reviewer posted for this diff (patch id), or undefined. Rebases keep the patch id. */
export function reusableVerdict(comments, patch) {
  if (!patch) return undefined;
  const line = new RegExp(`^Patch:\\s*${patch}\\s*$`, "m");
  // The gate's own trust test: github-actions[bot] and a `Reviewer: agent-review` line.
  return comments.find((comment) => line.test(comment.body ?? "") && isCiReviewer({ author: comment.user?.login }, parseVerdict(comment.body)));
}

/** The commit status for a rendered verdict comment. */
export function statusForVerdict(text) {
  const verdict = /^Verdict:\s*(PASS\+NOTES|PASS|FAIL)\s*$/m.exec(text)?.[1] ?? null;
  if (verdict === "FAIL") return { state: "failure", description: "agent review: FAIL (see the verdict comment)" };
  if (verdict) return { state: "success", description: `agent review: ${verdict}` };
  return { state: "error", description: "agent review: no verdict" };
}

async function api(method, route, token, body) {
  const response = await fetch(`https://api.github.com${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`GitHub API ${method} ${route} failed: ${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function ghAll(route, token) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = await api("GET", `${route}?per_page=100&page=${page}`, token);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

async function main() {
  const need = (name) => process.env[name] || (() => { throw new Error(`${name} is required`); })();
  const pr = need("PR_NUMBER");
  const head = need("HEAD_SHA");
  const token = need("GH_TOKEN");
  const repository = need("GITHUB_REPOSITORY");
  const work = path.resolve(need("PR_DIR"));

  const pull = await api("GET", `/repos/${repository}/pulls/${pr}`, token);
  if (pull.state !== "open" || pull.draft) return console.log(`verdict: PR #${pr} is closed or a draft; nothing to do`);
  if (pull.head.repo?.full_name !== repository) return console.log("verdict: a fork PR; the owner reviews it by hand");
  if (pull.head.sha !== head) return console.log("verdict: the PR head moved; a newer run reviews it");
  if (!touchesSrcFiles(readNameOnly(pull.base.sha, head, work))) return console.log("verdict: no src/ change; the gate needs no verdict");

  const checks = () => api("GET", `/repos/${repository}/commits/${head}/check-runs?per_page=100`, token).then((data) => data.check_runs ?? []);
  const needed = ["ci", "e2e", "witness"];
  const passed = (runs, name) => runs.some((run) => run.app?.slug === "github-actions" && run.name === name && run.status === "completed" && run.conclusion === "success");

  const patch = readPatchId(pull.base.sha, head, work);
  const existing = reusableVerdict(await ghAll(`/repos/${repository}/issues/${pr}/comments`, token), patch);
  if (existing) {
    // A rebase or "Update branch" keeps the diff, so the first verdict stands. Give this head its status once CI is green.
    const runs = await checks().catch(() => []);
    if (needed.every((name) => passed(runs, name))) await api("POST", `/repos/${repository}/statuses/${head}`, token, { ...statusForVerdict(existing.body), context: STATUS_CONTEXT });
    return console.log("verdict: this diff already has a verdict; the first one is final");
  }

  const fail = async (kind) => {
    await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: failureComment(kind) });
    await api("POST", `/repos/${repository}/statuses/${head}`, token, { state: "error", context: STATUS_CONTEXT, description: `agent review did not finish: ${FAILURES[kind]}`.slice(0, 140) });
    process.exitCode = 1;
  };

  let data = null;
  try {
    data = JSON.parse(readFileSync(need("FINDINGS_FILE"), "utf8"));
  } catch {
    console.error("verdict: no findings file");
  }
  const { review, failure } = reviewFromFindings(data);
  if (failure) return fail(failure);

  // The verdict cites CI: wait for the jobs to finish, then check them.
  let seen = [];
  for (let waited = 0; ; waited += 30) {
    seen = await checks().catch(() => []);
    const running = needed.some((name) => !seen.some((run) => run.name === name && run.status === "completed"));
    if (!running || waited >= Number(process.env.CI_WAIT_SECONDS || 1500)) break;
    await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
  if (!needed.every((name) => passed(seen, name))) return fail("ci");

  const errors = validateReview(review);
  if (errors.length > 0) {
    console.error(`verdict: the review is not complete:\n${errors.slice(0, 5).join("\n")}`);
    return fail("incomplete");
  }
  const verdict = renderVerdict({ head, patch, reviewer: `${REVIEWER_PREFIX} (opencode-pr-review ${path.basename(data.model || "unknown model")})`, review });
  await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: verdict });
  await api("POST", `/repos/${repository}/statuses/${head}`, token, { ...statusForVerdict(verdict), context: STATUS_CONTEXT });
  console.log(`verdict: ${verdict.split("\n")[0]}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`verdict: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
