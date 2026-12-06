#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints progress to the job log. */
/**
 * The CI reviewer (Factory v3, plan 4.4), run by `.github/workflows/agent-review.yml`.
 * This script and its helpers come from `main`; the PR code is only data in WORK_DIR.
 *
 *  1. check the PR (open, not a draft, same repo, head as asked);
 *  2. wait for ci, e2e and witness, then write the PR text next to the code;
 *  3. run the opencode verifier as another unix user, with a one-run token and the
 *     key proxy URL (it never holds the real key or the GitHub token);
 *  4. turn its JSON into the verdict (`verdict.mjs`), post the verdict comment, one
 *     inline thread per confirmed finding, and the `review/verdict` status.
 *
 * Env: PR_NUMBER HEAD_SHA GH_TOKEN GITHUB_REPOSITORY WORK_DIR PROXY_PORT PROXY_TOKEN
 *      [AGENT_USER=agentrun] [REVIEW_MODEL] [REVIEW_TIMEOUT_SECONDS=2400]
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCiReviewer, parseVerdict, readNameOnly, readPatchId, touchesSrcFiles } from "./check-review-gate.mjs";
import { delegatePermissions, gitGuardEnv } from "./delegate-config.mjs";
import { buildReviewPrompt } from "./review-prompt.mjs";
import { createRedactor } from "./redact-log.mjs";
import { renderVerdict, validateReview } from "./verdict.mjs";

export const STATUS_CONTEXT = "review/verdict";
export const REVIEWER_PREFIX = "agent-review";
const MAX_INLINE = 20;
const LOG_LIMIT = 200_000;

/** What the bot says when the review did not finish. Fixed text only: the verifier's output is PR-controlled and the gate trusts this bot. */
export const FAILURES = {
  ci: "ci, e2e or witness is not green at this head",
  nothing: "the verifier wrote no review",
  incomplete: "the verifier's review was incomplete or unproven",
};
export function failureComment(kind) {
  return `Agent review did not finish: ${FAILURES[kind] ?? "an error"}. See the job log of the agent-review run; run it again after a fix.\n`;
}
const oneLine = (text, max) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** One inline thread per confirmed finding that has a real line. */
export function inlineComments(review) {
  return (review?.findings ?? [])
    .filter((finding) => finding?.status === "confirmed" && typeof finding.file === "string" && finding.file.trim() !== "" && Number.isInteger(finding.line) && finding.line > 0)
    .slice(0, MAX_INLINE)
    .map((finding) => ({
      path: finding.file,
      line: finding.line,
      side: "RIGHT",
      body: [
        `**${finding.blocks === true ? "Blocks the merge" : "Note"}**: ${oneLine(finding.claim, 300)}`,
        "",
        `Proof: \`${oneLine(finding.command, 160)}\` → ${oneLine(finding.output, 240)}`,
        "",
        "Reply with `Fixed in <sha>: <what>`, `Not a bug: <why>`, or `Partly fixed in <sha>: <what>; the rest is not worth it: <why>`, then resolve this thread.",
      ].join("\n"),
    }));
}

/** The confirmed findings as list lines. Every line starts with "- ", so none can read as a `Verdict:` field. */
export function fallbackLines(review) {
  return (review?.findings ?? [])
    .filter((finding) => finding?.status === "confirmed")
    .map((finding) => `- \`${oneLine(finding.file, 80)}:${oneLine(finding.line, 8)}\` ${oneLine(finding.claim, 300)}`)
    .join("\n");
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

/** The reviewer sees the proxy, a one-run token, and nothing else. */
export function agentEnv({ home, pathEnv, port, token, permissions }) {
  const config = {
    permissions,
    provider: { "opencode-go": { options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: token } } },
  };
  return {
    PATH: pathEnv,
    HOME: home,
    LANG: "C.UTF-8",
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    OPENCODE_API_KEY: token,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    CI: "1",
    ...gitGuardEnv(),
  };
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
    const batch = await api("GET", `${route}${route.includes("?") ? "&" : "?"}per_page=100&page=${page}`, token);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

function runAgent({ user, work, env, prompt, model, title, timeoutSeconds, logFile }) {
  const redact = createRedactor().redact;
  return new Promise((resolve) => {
    const args = ["-n", "-u", user, "-H", "env", "-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
      "timeout", "-s", "KILL", String(timeoutSeconds), "opencode", "run", "--standalone", "--archived", "--title", title, "--model", model];
    const child = spawn("sudo", args, { cwd: work, stdio: ["pipe", "pipe", "pipe"], detached: true }); // NOSONAR:S4036 -- sudo from PATH on the runner.
    // Only a bounded tail: the verifier runs PR code that can print without limit.
    let log = "";
    const take = (chunk) => { log = (log + chunk.toString()).slice(-LOG_LIMIT); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, timeoutSeconds * 1000);
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      writeFileSync(logFile, redact(log));
      resolve(code);
    };
    child.on("close", (code) => finish(code ?? 1));
    child.on("error", () => finish(1));
    // sudo or opencode can exit before it reads the prompt: that is a failed run, not a crash.
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}

async function main() {
  const need = (name) => process.env[name] || (() => { throw new Error(`${name} is required`); })();
  const pr = need("PR_NUMBER");
  const head = need("HEAD_SHA");
  const token = need("GH_TOKEN");
  const repository = need("GITHUB_REPOSITORY");
  const work = path.resolve(need("WORK_DIR"));
  const port = need("PROXY_PORT");
  const proxyToken = need("PROXY_TOKEN");
  const user = process.env.AGENT_USER || "agentrun";
  const model = process.env.REVIEW_MODEL || "opencode-go/deepseek-v4.1-flash";
  const reviewer = `${REVIEWER_PREFIX} (opencode ${path.basename(model)})`;

  const pull = await api("GET", `/repos/${repository}/pulls/${pr}`, token);
  if (pull.state !== "open") return console.log(`agent-review: PR #${pr} is not open; nothing to do`);
  if (pull.draft) return console.log(`agent-review: PR #${pr} is a draft; nothing to do`);
  if (pull.head.repo?.full_name !== repository) return console.log("agent-review: a fork PR; the owner reviews it by hand");
  if (pull.head.sha !== head) return console.log("agent-review: the PR head moved; a newer run reviews it");

  if (!touchesSrcFiles(readNameOnly(pull.base.sha, head, work))) return console.log("agent-review: no src/ change; the gate needs no verdict");
  const patch = readPatchId(pull.base.sha, head, work);
  const comments = await ghAll(`/repos/${repository}/issues/${pr}/comments`, token);
  const existing = reusableVerdict(comments, patch);
  if (existing) {
    // A rebase or "Update branch" keeps the diff, so the verdict stands. The gate may have run before CI was green:
    // CI is done now, so give this head its status from the first verdict (the first one is final).
    const runs = await api("GET", `/repos/${repository}/commits/${head}/check-runs?per_page=100`, token).then((data) => data.check_runs ?? []).catch(() => []);
    const green = ["ci", "e2e", "witness"].every((name) => runs.some((run) => run.app?.slug === "github-actions" && run.name === name && run.status === "completed" && run.conclusion === "success"));
    if (green) await api("POST", `/repos/${repository}/statuses/${head}`, token, { ...statusForVerdict(existing.body), context: STATUS_CONTEXT });
    return console.log(`agent-review: this diff already has a verdict; the first one is final${green ? "; status set for this head" : ""}`);
  }

  const logs = path.join(work, "logs/delegate");
  mkdirSync(logs, { recursive: true });
  const out = `logs/delegate/review-${pr}.json`;
  const prFile = `logs/delegate/pr-${pr}.md`;
  writeFileSync(path.join(work, prFile), `# ${pull.title}\n\n${pull.body ?? ""}\n`);

  // The prompt says ci, e2e and witness passed: wait for them to finish, then check it.
  const checks = () => api("GET", `/repos/${repository}/commits/${head}/check-runs?per_page=100`, token).then((data) =>
    (data.check_runs ?? []).map((run) => ({ name: run.name, bucket: run.status !== "completed" ? "pending" : run.conclusion === "success" ? "pass" : run.conclusion === "skipped" ? "skipping" : "fail" })));
  const needed = ["ci", "e2e", "witness"];
  let seen = [];
  for (let waited = 0; ; waited += 30) {
    seen = await checks().catch(() => []);
    const pending = needed.some((name) => seen.some((run) => run.name === name && run.bucket === "pending")) || needed.some((name) => !seen.some((run) => run.name === name));
    if (!pending || waited >= Number(process.env.CI_WAIT_SECONDS || 1500)) break;
    await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
  const notGreen = needed.filter((name) => !seen.some((run) => run.name === name && run.bucket === "pass")).map((name) => ({ name, bucket: "not green or not reported" }));
  if (notGreen.length > 0) {
    console.error(`agent-review: CI is not green at this head: ${notGreen.map((run) => `${run.name} ${run.bucket}`).join(", ")}`);
    await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: failureComment("ci") });
    await api("POST", `/repos/${repository}/statuses/${head}`, token, { state: "error", context: STATUS_CONTEXT, description: oneLine(`agent review did not finish: ${FAILURES.ci}`, 140) });
    process.exitCode = 1;
    return;
  }
  const trusted = process.env.TRUSTED_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const rules = [readFileSync(path.join(trusted, "AGENTS.md"), "utf8"), readFileSync(path.join(trusted, ".agents/skills/verify-pr/SKILL.md"), "utf8")].join("\n\n---\n\n");

  const edit = out;
  const permissions = delegatePermissions({ mode: "review", main: work, edit });
  const prompt = buildReviewPrompt({ pr, work, head, out, focus: "the whole PR", ciPrFile: prFile, rules });
  const logFile = path.join(logs, `review-${pr}.log`);
  const code = await runAgent({
    user, work, prompt, model, title: `review ${pr}`, logFile,
    timeoutSeconds: Number(process.env.REVIEW_TIMEOUT_SECONDS || 2400),
    env: agentEnv({ home: `/home/${user}`, pathEnv: process.env.AGENT_PATH || process.env.PATH, port, token: proxyToken, permissions }),
  });

  const fail = async (kind) => {
    // The log tail goes to the job log only. A PR can make the verifier print anything, and the
    // gate trusts this bot's comments: never copy verifier output into a comment.
    try { console.error(createRedactor().redact(readFileSync(logFile, "utf8").split("\n").slice(-20).join("\n"))); } catch { /* no log */ }
    await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: failureComment(kind) });
    await api("POST", `/repos/${repository}/statuses/${head}`, token, { state: "error", context: STATUS_CONTEXT, description: oneLine(`agent review did not finish: ${FAILURES[kind]}`, 140) });
    process.exitCode = 1;
  };

  let review;
  try {
    review = JSON.parse(readFileSync(path.join(work, out), "utf8"));
  } catch {
    console.error(`agent-review: no review file (exit ${code})`);
    return fail("nothing");
  }
  const errors = validateReview(review);
  if (errors.length > 0) {
    console.error(`agent-review: the review is not complete:\n${errors.slice(0, 5).join("\n")}`);
    return fail("incomplete");
  }

  const verdict = renderVerdict({ head, patch, reviewer, review });
  await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: verdict });
  // The status first: the gate must get its result even when the inline threads cannot be placed.
  await api("POST", `/repos/${repository}/statuses/${head}`, token, { ...statusForVerdict(verdict), context: STATUS_CONTEXT });
  const threads = inlineComments(review);
  if (threads.length > 0) {
    try {
      await api("POST", `/repos/${repository}/pulls/${pr}/reviews`, token, { commit_id: head, event: "COMMENT", body: "Agent review findings. Each thread needs one reply and a resolve (AGENTS.md).", comments: threads });
    } catch (error) {
      // One line outside the diff makes GitHub refuse the whole review (422): list the findings instead.
      console.error(`agent-review: inline threads refused: ${error.message}`);
      await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: `Agent review findings (could not be placed inline):\n${fallbackLines(review)}\nReply to each with \`Fixed in <sha>\`, \`Not a bug\`, or \`Partly fixed\`.\n` });
    }
  }
  console.log(`agent-review: ${verdict.split("\n")[0]}; ${threads.length} inline thread(s)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`agent-review: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
