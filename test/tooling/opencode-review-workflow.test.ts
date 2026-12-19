import { readFileSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import { describe, expect, it } from "vitest";

// The CI review workflow: a bug hunter and a design reviewer of
// tardigrde/opencode-pr-review, and a verdict job that turns the hunter's proven
// findings into the status the `review` gate reads. It starts after CI is green
// (the action refuses a CI run without the conclusion "success"), runs from main,
// and pins every action to one exact commit.
//
// Every field the action or the key safety depends on is pinned to its exact
// value. A new action input, step or trigger fails here and must be reviewed:
// an extra input such as `proxy-upstream` would send the key elsewhere.

type Step = { name?: string; id?: string; if?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string>; run?: string };
type Job = {
  if?: string;
  "runs-on"?: string;
  environment?: string;
  "timeout-minutes"?: number;
  needs?: string;
  permissions?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; "max-parallel"?: number; matrix: { include: Array<Record<string, string | number>> } };
  steps: Step[];
};
type Workflow = {
  name?: string;
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

const wf = loadYaml(readFileSync(".github/workflows/opencode-pr-review.yml", "utf8")) as Workflow;
const job = wf.jobs.review;
const verdict = wf.jobs.verdict;

const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const SETUP_NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";
// tardigrde/opencode-pr-review v1.6.0: git ls-remote https://github.com/tardigrde/opencode-pr-review refs/tags/v1.6.0
const ACTION = "tardigrde/opencode-pr-review@447bcd71079baa245b09a43a8a3c6cebbf6fcc88";

const MANUAL = "(github.event_name == 'workflow_dispatch' && github.actor_id == github.repository_owner_id && github.triggering_actor == github.actor)";
const AFTER_CI =
  "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.head_repository.id == github.repository_id && !startsWith(github.event.workflow_run.head_branch, 'renovate/') && !startsWith(github.event.workflow_run.head_branch, 'dependabot/'))";

describe("opencode-pr-review workflow", () => {
  it("has exactly two jobs and no env, defaults or services at any level", () => {
    expect(Object.keys(wf).sort()).toEqual(["concurrency", "jobs", "name", "on", "permissions"]);
    expect(wf.name).toBe("OpenCode PR review");
    expect(Object.keys(wf.jobs)).toEqual(["review", "verdict"]);
    expect(Object.keys(job).sort()).toEqual(["environment", "if", "permissions", "runs-on", "steps", "strategy", "timeout-minutes"]);
    expect(wf.concurrency).toEqual({
      group: "opencode-pr-review-${{ inputs.pr || github.event.workflow_run.pull_requests[0].number || github.run_id }}",
      "cancel-in-progress": true,
    });
  });

  it("starts after a green CI run or by the owner, never from the PR branch", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["workflow_dispatch", "workflow_run"]);
    expect(wf.on.workflow_dispatch).toEqual({ inputs: { pr: { description: "Pull request number to review", required: true, type: "string" } } });
    expect(wf.on.workflow_run).toEqual({ workflows: ["CI"], types: ["completed"] });
  });

  it("reviews only a green same-repo PR that is not a bot's; a manual run needs the owner", () => {
    expect(job.if).toBe(`\${{ ${MANUAL} || ${AFTER_CI} }}`);
  });

  it("holds the key in the agent-review Environment and reads the model from its variable", () => {
    expect(job.environment).toBe("agent-review");
    expect(job.steps[2].with?.["opencode-api-key"]).toBe("${{ secrets.OPENCODE_API_KEY }}");
    expect(job.steps[2].with?.model).toBe("${{ vars.OPENCODE_REVIEW_MODEL }}");
    expect(job.steps[2].with?.["proxy-upstream"]).toBe("${{ vars.OPENCODE_REVIEW_UPSTREAM }}");
  });

  it("gives the model job no status write, and only the verdict job can set the status", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({ contents: "read", "pull-requests": "write" });
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBe(120);
    expect(verdict.permissions).toEqual({ contents: "read", "pull-requests": "write", statuses: "write", checks: "read" });
    expect(verdict.environment).toBeUndefined();
  });

  it("runs a proving hunter and a read-only design reviewer in parallel", () => {
    expect(job.strategy?.matrix).toEqual({
      include: [
        { id: "hunter", "allow-shell": "true", "setup-command": "npm ci --ignore-scripts --no-audit --no-fund --loglevel=error", "max-steps": 180, "timeout-seconds": 3000, "max-findings": 10 },
        { id: "design", "allow-shell": "false", "setup-command": "", "max-steps": 100, "timeout-seconds": 1800, "max-findings": 5 },
      ],
    });
    expect(job.strategy?.["fail-fast"]).toBe(false);
    expect(job.strategy?.["max-parallel"]).toBe(2);
  });

  it("has exactly these four steps with exactly these inputs", () => {
    expect(job.steps).toEqual([
      {
        uses: CHECKOUT,
        with: {
          ref: "${{ github.event.workflow_run.head_sha || format('refs/pull/{0}/head', inputs.pr) }}",
          "fetch-depth": 0,
          "persist-credentials": false,
        },
      },
      { uses: SETUP_NODE, with: { "node-version": "24" } },
      {
        id: "review",
        uses: ACTION,
        with: {
          mode: "protected",
          "pr-number": "${{ inputs.pr }}",
          "allowed-dispatchers": "${{ github.repository_owner_id }}",
          model: "${{ vars.OPENCODE_REVIEW_MODEL }}",
          "proxy-upstream": "${{ vars.OPENCODE_REVIEW_UPSTREAM }}",
          "opencode-api-key": "${{ secrets.OPENCODE_API_KEY }}",
          "github-token": "${{ secrets.GITHUB_TOKEN }}",
          "reviewer-id": "${{ matrix.id }}",
          "prompt-file": ".github/review/${{ matrix.id }}.md",
          "allow-shell": "${{ matrix.allow-shell }}",
          "setup-command": "${{ matrix.setup-command }}",
          "max-steps": "${{ matrix.max-steps }}",
          "timeout-seconds": "${{ matrix.timeout-seconds }}",
          "max-findings": "${{ matrix.max-findings }}",
          "severity-threshold": "low",
          force: "${{ github.event_name == 'workflow_dispatch' }}",
        },
      },
      {
        uses: expect.stringMatching(/^actions\/upload-artifact@[0-9a-f]{40}$/),
        if: "matrix.id == 'hunter' && steps.review.outputs.findings-file != ''",
        with: { name: "hunter-findings", path: "${{ steps.review.outputs.findings-file }}" },
      },
    ]);
  });

  it("takes the verdict from the hunter's file with scripts from the default branch, never from the PR", () => {
    expect(verdict.needs).toBe("review");
    expect(verdict.if).toBe("${{ !cancelled() && needs.review.result != 'skipped' }}");
    for (const step of verdict.steps) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
    expect(verdict.steps[1].with).toEqual({ ref: "${{ github.event.repository.default_branch }}", path: "trusted", "persist-credentials": false });
    expect(verdict.steps.at(-1)?.run).toContain("node trusted/scripts/post-verdict.mjs");
    expect(verdict.steps.at(-1)?.run).not.toContain("pr/");
  });

  it("gives each reviewer its prompt file", () => {
    for (const id of ["hunter", "design"]) expect(readFileSync(`.github/review/${id}.md`, "utf8")).toContain("## Gotchas in this repo");
  });
});
