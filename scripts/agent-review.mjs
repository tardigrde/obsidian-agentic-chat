#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints progress to the job log. */
/**
 * The CI reviewer (Factory v3, plan 4.4), run by `.github/workflows/agent-review.yml`.
 * This script and its helpers come from `main`; the PR code is only data in WORK_DIR.
 *
 *  1. check the PR (open, not a draft, same repo, head as asked);
 *  2. write the finder state and the PR text next to the code;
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
import { pathToFileURL } from "node:url";
import { readNameOnly, readPatchId, touchesSrcFiles } from "./check-review-gate.mjs";
import { delegatePermissions, gitGuardEnv } from "./delegate-config.mjs";
import { render as renderFinder, waitForJob, findingsFor } from "./delegate-opencode.mjs";
import { buildReviewPrompt } from "./review-prompt.mjs";
import { createRedactor } from "./redact-log.mjs";
import { parseFinder, renderVerdict, validateReview } from "./verdict.mjs";

export const STATUS_CONTEXT = "review/verdict";
export const REVIEWER_PREFIX = "agent-review";
const MAX_INLINE = 20;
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
      "opencode", "run", "--standalone", "--archived", "--title", title, "--model", model];
    const child = spawn("sudo", args, { cwd: work, stdio: ["pipe", "pipe", "pipe"], detached: true }); // NOSONAR:S4036 -- sudo from PATH on the runner.
    let log = "";
    const take = (chunk) => { log += chunk.toString(); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, timeoutSeconds * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      writeFileSync(logFile, redact(log));
      resolve(code ?? 1);
    });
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
  if (pull.head.sha !== head) return console.log(`agent-review: the PR head moved to ${pull.head.sha.slice(0, 7)}; a newer run reviews it`);

  if (!touchesSrcFiles(readNameOnly(pull.base.sha, head, work))) return console.log("agent-review: no src/ change; the gate needs no verdict");
  const patch = readPatchId(pull.base.sha, head, work);
  const comments = await ghAll(`/repos/${repository}/issues/${pr}/comments`, token);
  if (patch && comments.some((comment) => new RegExp(`^Patch:\\s*${patch}\\s*$`, "m").test(comment.body ?? "") && /^Verdict:/m.test(comment.body ?? ""))) {
    return console.log("agent-review: this diff already has a verdict; the first one is final");
  }

  const logs = path.join(work, "logs/delegate");
  mkdirSync(logs, { recursive: true });
  const out = `logs/delegate/review-${pr}.json`;
  const prFile = `logs/delegate/pr-${pr}.md`;
  writeFileSync(path.join(work, prFile), `# ${pull.title}\n\n${pull.body ?? ""}\n`);

  // The finder runs in its own workflow; wait for it, as the local reviewer does.
  const checks = () => api("GET", `/repos/${repository}/commits/${head}/check-runs?per_page=100`, token).then((data) =>
    (data.check_runs ?? []).map((run) => ({ name: run.name, bucket: run.status !== "completed" ? "pending" : run.conclusion === "success" ? "pass" : run.conclusion === "skipped" ? "skipping" : "fail" })));
  let state = "unknown";
  let waited = 0;
  try {
    const snapshot = { value: await checks() };
    const result = await waitForJob(() => snapshot.value, {
      waitSeconds: Number(process.env.REVIEW_FINDER_WAIT || 1800),
      intervalSeconds: 20,
      sleep: async (seconds) => { await new Promise((resolve) => setTimeout(resolve, seconds * 1000)); snapshot.value = await checks(); },
    });
    state = result.state;
    waited = result.waited;
  } catch (error) {
    console.error(`agent-review: cannot read the finder state: ${error.message}`);
  }
  let findings = [];
  if (state === "pass") {
    const inline = await ghAll(`/repos/${repository}/pulls/${pr}/comments`, token);
    findings = findingsFor(inline.map((comment) => ({ login: comment.user?.login, commit_id: comment.commit_id, path: comment.path, line: comment.line, original_line: comment.original_line, body: comment.body })), head);
  }
  writeFileSync(path.join(logs, `opencode-${pr}.md`), renderFinder(state, findings, waited));

  const edit = out;
  const permissions = delegatePermissions({ mode: "review", main: work, edit });
  const prompt = buildReviewPrompt({ pr, work, head, out, focus: "the whole PR", ciPrFile: prFile });
  const logFile = path.join(logs, `review-${pr}.log`);
  const code = await runAgent({
    user, work, prompt, model, title: `review ${pr}`, logFile,
    timeoutSeconds: Number(process.env.REVIEW_TIMEOUT_SECONDS || 2400),
    env: agentEnv({ home: `/home/${user}`, pathEnv: process.env.AGENT_PATH || process.env.PATH, port, token: proxyToken, permissions }),
  });

  const fail = async (reason) => {
    let tail = "";
    try { tail = createRedactor().redact(readFileSync(logFile, "utf8").split("\n").slice(-20).join("\n")); } catch { /* no log */ }
    await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: `Agent review did not finish: ${reason}\n\n\`\`\`\n${tail}\n\`\`\`\n` });
    await api("POST", `/repos/${repository}/statuses/${head}`, token, { state: "error", context: STATUS_CONTEXT, description: oneLine(`agent review did not finish: ${reason}`, 140) });
    process.exitCode = 1;
  };

  let review;
  try {
    review = JSON.parse(readFileSync(path.join(work, out), "utf8"));
  } catch {
    return fail(`no review written (exit ${code})`);
  }
  const errors = validateReview(review, parseFinder(readFileSync(path.join(logs, `opencode-${pr}.md`), "utf8")));
  if (errors.length > 0) return fail(`the review is not complete: ${errors.slice(0, 3).join("; ")}`);

  const verdict = renderVerdict({ head, patch, reviewer, finder: parseFinder(readFileSync(path.join(logs, `opencode-${pr}.md`), "utf8")), review });
  await api("POST", `/repos/${repository}/issues/${pr}/comments`, token, { body: verdict });
  const threads = inlineComments(review);
  if (threads.length > 0) {
    await api("POST", `/repos/${repository}/pulls/${pr}/reviews`, token, { commit_id: head, event: "COMMENT", body: "Agent review findings. Each thread needs one reply and a resolve (AGENTS.md).", comments: threads });
  }
  await api("POST", `/repos/${repository}/statuses/${head}`, token, { ...statusForVerdict(verdict), context: STATUS_CONTEXT });
  console.log(`agent-review: ${verdict.split("\n")[0]}; ${threads.length} inline thread(s)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`agent-review: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
