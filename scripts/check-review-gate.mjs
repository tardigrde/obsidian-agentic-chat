#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the gate summary and every error. */
import { execFileSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * The `review` check: one agent-review verdict per head (BRAIN-44 P3).
 *
 * It fails until the first verdict at the current head is PASS or PASS+NOTES.
 * The first verdict at a head is final: asking again does not change it, so a
 * FAIL is cleared only by a new head (a fix). `scripts/verdict.mjs` writes the
 * verdict from the reviewer's proven findings; `npm run delegate -- review`
 * posts it and runs this check again. A PR opened by a bot (Renovate,
 * Dependabot; Renovate: `renovate/` head branch, this repo, trusted account) needs no verdict: CI
 * decides. So does a PR with no change under `src/`. "No verdict yet" is `pending`: the
 * job sets the `review/verdict` commit status (pending, success, failure). The PR size is printed, never
 * enforced (#393 D7).
 *
 * A verdict is a comment that contains all of:
 *   Verdict: PASS | PASS+NOTES | FAIL
 *   Head: <commit>
 *   Reviewer: <agent/session>
 *   Fast lane: <result with a test count, e.g. "PASS (1702 passed, 173 files)">,
 *              or "CI ..." when the gate itself sees the ci and e2e checks pass at the head
 *
 * The comment must be at the current head and come from an OWNER, MEMBER, or
 * COLLABORATOR account that is not a bot. Comments are ordered by creation
 * time, so editing an old comment does not move it. A different GitHub account is
 * preferred. On a single-account repository, set REVIEW_GATE_SINGLE_ACCOUNT=1
 * and keep the separate-agent rule in the process, not in GitHub.
 */

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const FAST_LANE_COUNT = /\b\d+\s+passed\b/i;
/** "Fast lane: CI ..." cites CI instead of a local run; the gate checks CI itself. */
const FAST_LANE_CI = /^CI\b/;

/** Added lines and touched files under `src/`. See measureNumstat. */
const LIMITS = { changedLines: 1000, changedFiles: 25 };
const GENERATED = [
  /^package-lock\.json$/,
  /^pnpm-lock\.yaml$/,
  /^yarn\.lock$/,
  /\.min\.(?:js|css)$/,
  /^coverage\//,
  /^logs\//,
];

/** One path from `git diff --numstat -z` (never a rename pair). */
export function isGeneratedFile(file) {
  const path = String(file);
  return GENERATED.some((pattern) => pattern.test(path));
}

/** Why a comment is not a verdict: the first field that failed, with the line it read. Null when it parses. */
export function verdictProblem(body) {
  if (parseVerdict(body)) return null;
  const lines = String(body ?? "").split(/\r?\n/).map((line) => line.trim().replace(/^\*+/, "").replace(/\*+$/, "").trim());
  const find = (name) => lines.find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  const verdict = find("Verdict");
  if (!verdict) return "no Verdict: line";
  if (!/^Verdict:\s*(?:PASS(?:\+NOTES)?|FAIL)$/i.test(verdict) || !/^(?:PASS(?:\+NOTES)?|FAIL)$/.test(verdict.slice(8).trim())) return `bad Verdict line: "${verdict.slice(0, 80)}"`;
  const head = find("Head");
  if (!head) return "no Head: line";
  if (!/^[0-9a-f]{7,40}$/.test(head.slice(5).replaceAll("`", "").trim())) return `bad Head line: "${head.slice(0, 80)}"`;
  if (!find("Reviewer")) return "no Reviewer: line";
  return `bad or missing Fast lane line: "${(find("Fast lane") ?? "none").slice(0, 80)}"`;
}

export function parseVerdict(body) {
  const text = String(body ?? "");
  const field = (name) => {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine
        .trim()
        .replace(/^\*+/, "")
        .replace(/\*+$/, "")
        .trim();
      if (!line.toLowerCase().startsWith(`${name.toLowerCase()}:`)) continue;
      return line.slice(name.length + 1).trim();
    }
    return null;
  };
  const verdict = field("Verdict");
  const head = field("Head")?.replaceAll("`", "").trim() ?? null;
  const reviewer =
    field("Reviewer")
      ?.replace(/[^\w .@:/-]/g, "")
      .slice(0, 80) || null;
  const patchField = field("Patch")?.replaceAll("`", "").trim() ?? "";
  const patch = /^[0-9a-f]{40}$/.test(patchField) ? patchField : null;
  const fastLane = field("Fast lane") ?? "";
  const citesCi = !FAST_LANE_COUNT.test(fastLane) && FAST_LANE_CI.test(fastLane);
  const hasFastLane = FAST_LANE_COUNT.test(fastLane) || citesCi;
  if (!/^(?:PASS(?:\+NOTES)?|FAIL)$/.test(verdict ?? "")) return null;
  if (!/^[0-9a-f]{7,40}$/.test(head ?? "")) return null;
  if (!reviewer || !hasFastLane) return null;
  return { verdict, head, patch, reviewer, citesCi };
}

/**
 * The CI reviewer (`scripts/post-verdict.mjs`, run from `main` by the `opencode-pr-review.yml` verdict job)
 * posts its verdict as `github-actions[bot]`. Only that bot, with a reviewer name
 * that starts with `agent-review`, counts as a bot author. A fork cannot post
 * here: its token is read-only.
 */
export function isCiReviewer(comment, parsed) {
  return (
    String(comment.author ?? "").toLowerCase() === "github-actions[bot]" &&
    String(parsed?.reviewer ?? "").startsWith("agent-review")
  );
}

function isTrustedAuthor(comment) {
  if (isCiReviewer(comment, comment.parsed)) return true;
  if (String(comment.authorType ?? "").toLowerCase() === "bot") return false;
  if (/\[bot\]$/i.test(String(comment.author ?? ""))) return false;
  return TRUSTED_ASSOCIATIONS.has(String(comment.authorAssociation ?? "").toUpperCase());
}

function headMatches(reviewed, current) {
  return reviewed.length >= 7 && current.startsWith(reviewed);
}

/**
 * A verdict applies at its head, or at any head whose diff has the same patch-id
 * (`git patch-id --stable` of `base...head`). A branch update that does not change
 * the diff keeps the verdict; a real fix changes the patch-id and needs a new one.
 */
function verdictApplies(parsed, headSha, patchId) {
  if (headMatches(parsed.head, headSha)) return true;
  return Boolean(patchId && parsed.patch && parsed.patch === patchId);
}

/** Size notes for the summary. They describe the PR; they never block it (D7). */
export function sizeNotes({ changedLines, changedFiles }) {
  const notes = [];
  if (changedLines > LIMITS.changedLines) {
    notes.push(`large PR: ${changedLines} added lines under src/ (review guide: ${LIMITS.changedLines})`);
  }
  if (changedFiles > LIMITS.changedFiles) {
    notes.push(`large PR: ${changedFiles} src/ files with added code (review guide: ${LIMITS.changedFiles})`);
  }
  return notes;
}

/**
 * The gate records the verdict it saw as an annotation on its own check run.
 * A check run cannot be deleted or edited, so a later run reads the first
 * record and a deleted or rewritten comment cannot replace it. `delegate.sh`
 * re-runs the check right after it posts, so the record follows the post.
 */
export const RECORD_TITLE = "review verdict";
const RECORD = /^verdict (PASS\+NOTES|PASS|FAIL) by (.+) at ([0-9a-f]{40})$/;

export function recordLine({ verdict, reviewer }, headSha) {
  return `verdict ${verdict} by ${String(reviewer).replace(/\s+/g, " ")} at ${headSha}`;
}

/** The first recorded verdict at this head, from earlier runs of this check. */
export function firstRecorded(runs, headSha) {
  const ordered = [...runs].sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)));
  for (const run of ordered) {
    for (const message of run.messages ?? []) {
      const match = RECORD.exec(String(message).trim());
      if (match && match[3] === headSha) return { verdict: match[1], reviewer: match[2] };
    }
  }
  return null;
}

export function reviewGate({
  comments,
  author,
  headSha,
  changedLines,
  changedFiles,
  labels = [],
  singleAccount = false,
  ciGreen = false,
  authorIsBot = false,
  recorded = null,
  touchesSrc = true,
  patchId = null,
}) {
  const errors = [];
  // No `src/` change: a model review cannot catch a shipped bug here; `ci` decides.
  if (!touchesSrc) {
    return {
      ok: true,
      pending: false,
      errors,
      record: null,
      noSrc: true,
      sizeNotes: [],
      verdict: null,
      reviewer: null,
      commentsAtHead: 0,
      ignoredAtHead: 0,
    };
  }
  const normalizedAuthor = String(author ?? "").toLowerCase();
  const candidates = comments
    .map((comment) => ({ ...comment, parsed: parseVerdict(comment.body) }))
    .filter((comment) => comment.parsed)
    .filter((comment) => verdictApplies(comment.parsed, headSha, patchId))
    .filter(isTrustedAuthor)
    .filter(
      (comment) =>
        singleAccount || String(comment.author ?? "").toLowerCase() !== normalizedAuthor,
    )
    // Creation time, not update time: editing an old comment must not reorder it.
    .sort((left, right) => String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")));
  // One verdict per head: the first one is final, so asking again cannot flip it.
  const latest = candidates[0];

  // A verdict is final when posted: an edit could turn a FAIL into a PASS, or
  // an old comment into the first verdict at this head.
  const edited = candidates.filter((comment) => comment.updatedAt && comment.updatedAt !== comment.createdAt);

  if (recorded) {
    // The first recorded verdict decides; the comments are not read again.
    if (recorded.verdict === "FAIL") {
      errors.push(
        `the verdict at head ${headSha.slice(0, 7)} is FAIL (${recorded.reviewer}), recorded by an earlier run of this check; push a fix, then review the new head`,
      );
    }
  } else if (edited.length > 0) {
    errors.push(
      `a verdict at head ${headSha.slice(0, 7)} was edited after it was posted; verdicts are final: push a new head and review it`,
    );
  } else if (!latest && !authorIsBot) {
    errors.push(
      `no verdict at head ${headSha.slice(0, 7)}; run \`npm run delegate -- review\` after ci and e2e pass`,
    );
  } else if (latest?.parsed.verdict === "FAIL") {
    errors.push(
      `the verdict at head ${headSha.slice(0, 7)} is FAIL (${latest.parsed.reviewer}); push a fix, then review the new head`,
    );
  } else if (latest?.parsed.citesCi && !ciGreen) {
    errors.push(
      `the verdict at head ${headSha.slice(0, 7)} cites CI, but the ci and e2e checks have not both passed at this head`,
    );
  }

  const ok = errors.length === 0;
  // "No verdict yet" is waiting, not a defect: it reports `pending`, not a failure.
  const pending = !ok && !recorded && edited.length === 0 && !latest;
  // Record the first verdict: a FAIL, or a PASS this run accepted. An edit burns
  // the head (recorded as FAIL), so deleting the edited comment and posting a
  // new PASS cannot clear it; only a new head can.
  let record = null;
  if (!recorded && edited.length > 0) {
    record = { verdict: "FAIL", reviewer: `${edited[0].parsed.reviewer} (edited)` };
  } else if (!recorded && latest && (latest.parsed.verdict === "FAIL" || ok)) {
    record = { verdict: latest.parsed.verdict, reviewer: latest.parsed.reviewer };
  }
  return {
    ok,
    pending,
    errors,
    record,
    sizeNotes: sizeNotes({ changedLines, changedFiles, labels }),
    verdict: recorded?.verdict ?? latest?.parsed.verdict ?? null,
    reviewer: recorded?.reviewer ?? latest?.parsed.reviewer ?? null,
    commentsAtHead: candidates.length,
    ignoredAtHead: Math.max(0, candidates.length - 1),
  };
}

/**
 * The size budget measures risky code only (#288): lines added under `src/`.
 * Deleted lines, tests, docs, skills, generated files, and lockfiles are free,
 * so a removal or a docs sweep does not show up as a large PR. The size is a
 * note, never a block.
 */
const BUDGETED_PREFIX = "src/";

/**
 * Size of a `git diff --numstat -z` output against the budget. With `-z`, git
 * never quotes a path and never mixes `=>` into it: a normal record is
 * `added\tdeleted\tpath\0`; a rename is `added\tdeleted\t\0old\0new\0`.
 * Only the destination path is judged, so a file moved into `src/` counts its
 * added lines. Binary files (`-`) add nothing.
 */
export function measureNumstat(output) {
  const tokens = String(output).split("\0");
  let changedLines = 0;
  let changedFiles = 0;
  let index = 0;
  while (index < tokens.length) {
    const record = tokens[index++];
    if (!record) continue;
    const firstTab = record.indexOf("\t");
    const secondTab = firstTab === -1 ? -1 : record.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const added = Number(record.slice(0, firstTab)) || 0;
    let destination = record.slice(secondTab + 1);
    if (destination === "") {
      index += 1; // rename source
      destination = tokens[index++] ?? "";
    }
    if (!destination.startsWith(BUDGETED_PREFIX) || isGeneratedFile(destination)) continue;
    if (added === 0) continue;
    changedFiles += 1;
    changedLines += added;
  }
  return { changedLines, changedFiles };
}

/**
 * True when the diff touches any path under `src/`, including a pure deletion
 * or a rename out of `src/`. Reads `git diff --name-only -z -M` output.
 */
export function touchesSrcFiles(nameOnlyOutput) {
  return String(nameOnlyOutput)
    .split("\0")
    .some((file) => file.startsWith(BUDGETED_PREFIX));
}

/**
 * A Renovate PR runs under a trusted account, so the account alone cannot tell it
 * from a human PR. The head branch `renovate/` tells it apart, but anyone can pick
 * a branch name: it counts only on a branch in this repository, opened by a trusted
 * account. A fork PR named `renovate/x` still needs a verdict.
 */
export function isRenovatePr({ ref, sameRepo, authorAssociation }) {
  return (
    sameRepo === true &&
    TRUSTED_ASSOCIATIONS.has(String(authorAssociation ?? "").toUpperCase()) &&
    String(ref ?? "").startsWith("renovate/")
  );
}

/** `git patch-id --stable` of `git diff base...head`; empty when the diff is empty. */
export function readPatchId(base, head, cwd = process.cwd()) {
  try {
    const diff = execFileSync( // NOSONAR:S6350 -- base and head SHAs are validated by the caller.
      "git", // NOSONAR:S4036 -- git is the repository tool, resolved from PATH in CI.
      // --binary: without it a binary file is one "differ" line and two contents share an id.
      ["diff", "--binary", `${base}...${head}`],
      { cwd, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
    );
    if (diff.trim() === "") return null;
    // --verbatim: the default strips whitespace, so an indentation-only change (YAML,
    // shell, a template string) would keep the old verdict. Line numbers and blob
    // hashes are still not part of the id, so a rebase that only moves the hunk keeps it.
    const out = execFileSync("git", ["patch-id", "--verbatim"], { cwd, input: diff, encoding: "utf8" }); // NOSONAR:S4036 -- git from PATH.
    return out.split(/\s+/)[0] || null;
  } catch {
    // No patch-id (a missing commit, a shallow clone): the verdict then matches the head only.
    return null;
  }
}

/** Run `git diff --name-only -z base...head` in `cwd`. */
export function readNameOnly(base, head, cwd = process.cwd()) {
  return execFileSync( // NOSONAR:S6350 -- base and head SHAs are validated by the caller.
    "git", // NOSONAR:S4036 -- git is the repository tool, resolved from PATH in CI.
    ["diff", "--name-only", "-z", "--no-renames", `${base}...${head}`],
    { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );
}

/** Run `git diff --numstat -z base...head` in `cwd`. */
export function readNumstat(base, head, cwd = process.cwd()) {
  return execFileSync( // NOSONAR:S6350 -- base and head SHAs are validated by the caller.
    "git", // NOSONAR:S4036 -- git is the repository tool, resolved from PATH in CI.
    ["diff", "--numstat", "-z", "-M", `${base}...${head}`],
    { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );
}

async function api(path, token) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${path} failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function apiAll(path, token) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = await api(`${path}${separator}per_page=100&page=${page}`, token);
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

function normalizeComment(item) {
  return {
    author: item.user?.login ?? "",
    authorType: item.user?.type ?? "",
    authorAssociation: item.author_association ?? "",
    body: item.body ?? "",
    createdAt: item.created_at ?? item.submitted_at ?? "",
    updatedAt: item.updated_at ?? "",
  };
}

/** The report lines. Pure, so tests can pin the wording. */
export function formatReport(result, size) {
  const lines = [
    `review: ${result.noSrc ? "pass (no src/ change)" : result.ok ? "pass" : result.pending ? "pending" : "no passing verdict"}; src/ size ${size.changedFiles} files, ${size.changedLines} added lines`,
  ];
  if (result.verdict) lines.push(`  verdict: ${result.verdict} by ${result.reviewer}`);
  if (result.ignoredAtHead > 0) lines.push(`  note: ${result.ignoredAtHead} later verdict(s) at this head ignored: the first one is final`);
  for (const error of result.errors) lines.push(`  error: ${error}`);
  for (const note of result.sizeNotes ?? []) lines.push(`  note: ${note}`);
  return lines;
}

/** Earlier runs of this check at the head, with their annotation messages. */
async function recordedRuns(repository, head, token) {
  const { check_runs: runs = [] } = await api(`/repos/${repository}/commits/${head}/check-runs?check_name=review&filter=all&per_page=100`, token);
  const done = runs.filter((run) => run.app?.slug === "github-actions" && run.status === "completed");
  return Promise.all(
    done.map(async (run) => ({
      startedAt: run.started_at,
      messages: (await api(`/repos/${repository}/check-runs/${run.id}/annotations?per_page=100`, token))
        .filter((annotation) => annotation.title === RECORD_TITLE)
        .map((annotation) => annotation.message),
    })),
  );
}

/**
 * Reads the three PR API fields that decide "a bot opened this": the account type,
 * the head repository, and the author association. Kept apart from `main` so a test
 * can feed it the shape the API returns (a deleted fork has `head.repo: null`).
 */
export function pullAuthorIsBot(pull, repository) {
  return (
    pull?.user?.type === "Bot" ||
    isRenovatePr({
      ref: pull?.head?.ref,
      sameRepo: pull?.head?.repo?.full_name === repository,
      authorAssociation: pull?.author_association,
    })
  );
}

async function main() {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const number = process.env.PR_NUMBER;
  if (!token || !repository || !number) {
    console.error("review: GH_TOKEN, GITHUB_REPOSITORY, and PR_NUMBER are required");
    process.exitCode = 1;
    return;
  }

  const pull = await api(`/repos/${repository}/pulls/${number}`, token);
  const fullSha = /^[0-9a-f]{40}$/;
  if (!fullSha.test(pull.head.sha) || !fullSha.test(pull.base.sha)) {
    console.error("review: GitHub returned an invalid commit SHA");
    process.exitCode = 1;
    return;
  }
  const head = execFileSync(
    "git", // NOSONAR:S4036 -- git is the repository tool, resolved from PATH in CI.
    ["rev-parse", "HEAD"],
    { encoding: "utf8" },
  ).trim();
  if (head !== pull.head.sha) {
    console.error("review: checked out head does not match the API head");
    process.exitCode = 1;
    return;
  }

  const [issueComments, reviews] = await Promise.all([
    apiAll(`/repos/${repository}/issues/${number}/comments`, token),
    apiAll(`/repos/${repository}/pulls/${number}/reviews`, token),
  ]);
  const comments = [...issueComments, ...reviews].map(normalizeComment);
  // A comment that starts a verdict but does not parse is ignored; say which line failed.
  for (const comment of comments) {
    if (!/^\s*\**Verdict:/im.test(String(comment.body ?? ""))) continue;
    const problem = verdictProblem(comment.body);
    if (problem) console.log(`review gate: ignored a comment by ${comment.author ?? "unknown"}: ${problem}`);
  }
  // A verdict may cite CI instead of a local fast lane; the gate checks CI itself.
  const checkRuns = await api(`/repos/${repository}/commits/${head}/check-runs?per_page=100`, token);
  const passed = new Set(
    (checkRuns.check_runs ?? [])
      // Only GitHub Actions jobs: a third-party app could report a check named "ci".
      .filter((run) => run.app?.slug === "github-actions")
      .filter((run) => run.status === "completed" && run.conclusion === "success")
      .map((run) => run.name),
  );
  const ciGreen = passed.has("ci") && passed.has("e2e");
  const recorded = firstRecorded(await recordedRuns(repository, head, token), head);
  const base = pull.base.sha;
  const diff = readNumstat(base, head);
  const size = measureNumstat(diff);
  const result = reviewGate({
    comments,
    author: pull.user?.login,
    headSha: head,
    changedLines: size.changedLines,
    changedFiles: size.changedFiles,
    labels: (pull.labels ?? []).map((label) => label.name),
    singleAccount: process.env.REVIEW_GATE_SINGLE_ACCOUNT === "1",
    ciGreen,
    authorIsBot: pullAuthorIsBot(pull, repository),
    recorded,
    touchesSrc: touchesSrcFiles(readNameOnly(base, head)),
    patchId: readPatchId(base, head),
  });
  // Record what this run saw, so a later run cannot see a different first verdict.
  if (result.record && process.env.GITHUB_ACTIONS === "true") {
    console.log(`::notice title=${RECORD_TITLE}::${recordLine(result.record, head)}`);
  }

  const lines = formatReport(result, size);
  for (const line of lines) console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Agent review\n\n${lines.map((line) => `- ${line.trim()}`).join("\n")}\n`);
  }
  await postStatus({ repository, head, token, result });
  // `REVIEW_STATUS_GATE=1`: the ruleset requires the `review/verdict` status, so
  // pending exits 0. Until then the job check stays the gate and pending is red.
  const pendingIsOk = process.env.REVIEW_STATUS_GATE === "1";
  if (!result.ok && !(result.pending && pendingIsOk)) process.exitCode = 1;
}

export const STATUS_CONTEXT = "review/verdict";

/** The commit status: success, failure, or pending (a verdict is still to come). */
export function statusFor(result) {
  const state = result.ok ? "success" : result.pending ? "pending" : "failure";
  const text = result.noSrc
    ? "no src/ change: no review needed"
    : result.ok
      ? `verdict ${result.verdict ?? "none needed"}`
      : (result.errors[0] ?? "no verdict");
  return { state, description: text.slice(0, 140) };
}

async function postStatus({ repository, head, token, result }) {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  const response = await fetch(`https://api.github.com/repos/${repository}/statuses/${head}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ ...statusFor(result), context: STATUS_CONTEXT }),
  });
  if (!response.ok) throw new Error(`cannot set the ${STATUS_CONTEXT} status: ${response.status}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    // A required check never passes blind: an API error is red; re-run the job.
    console.error(`review: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
