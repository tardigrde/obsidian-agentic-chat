import { readFileSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import { describe, expect, it } from "vitest";

// The opencode-pr-review dogfood workflow (factory v4, B3). It is advisory and
// runs beside the current Agent review: it starts after CI is green (the action
// refuses a CI run without the conclusion "success", so `requested` cannot
// work), runs from main in the Environment that holds the key, pins every
// action to one exact commit, and never writes a commit status.
//
// Every field the action or the key safety depends on is pinned to its exact
// value. A new action input, step or trigger fails here and must be reviewed:
// an extra input such as `proxy-upstream` would send the key elsewhere.

type Step = { uses?: string; with?: Record<string, string>; run?: string };
type Job = {
  if?: string;
  "runs-on"?: string;
  environment?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; "max-parallel"?: number; matrix: { include: Array<{ id: string; focus: string }> } };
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

const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const SETUP_NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";
// tardigrde/opencode-pr-review v1.4.0: git ls-remote https://github.com/tardigrde/opencode-pr-review refs/tags/v1.4.0
const ACTION = "tardigrde/opencode-pr-review@f106e5fc88612679ddf8d94842da012901c50436";

const MANUAL = "(github.event_name == 'workflow_dispatch' && github.actor_id == github.repository_owner_id && github.triggering_actor == github.actor)";
const AFTER_CI =
  "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.head_repository.id == github.repository_id && !startsWith(github.event.workflow_run.head_branch, 'renovate/') && !startsWith(github.event.workflow_run.head_branch, 'dependabot/'))";

describe("opencode-pr-review workflow", () => {
  it("has exactly one job and no env, defaults or services at any level", () => {
    expect(Object.keys(wf).sort()).toEqual(["concurrency", "jobs", "name", "on", "permissions"]);
    expect(wf.name).toBe("OpenCode PR review");
    expect(Object.keys(wf.jobs)).toEqual(["review"]);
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
  });

  it("is advisory: read-only contents, a review comment, no status write", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({ contents: "read", "pull-requests": "write" });
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBe(60);
  });

  it("runs two different reviewers in parallel", () => {
    expect(job.strategy?.matrix).toEqual({
      include: [
        { id: "correctness", focus: "correctness of the change, with a failing command as proof" },
        { id: "tests", focus: "does every new or changed test fail when the code it guards is broken" },
      ],
    });
    const ids = job.strategy?.matrix.include.map((entry) => entry.id) ?? [];
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(job.strategy ?? {}).sort()).toEqual(["fail-fast", "matrix", "max-parallel"]);
    expect(job.strategy?.["fail-fast"]).toBe(false);
    expect(job.strategy?.["max-parallel"]).toBe(2);
  });

  it("has exactly these three steps with exactly these inputs", () => {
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
        uses: ACTION,
        with: {
          mode: "protected",
          "pr-number": "${{ inputs.pr }}",
          "allowed-dispatchers": "${{ github.repository_owner_id }}",
          model: "${{ vars.OPENCODE_REVIEW_MODEL }}",
          "opencode-api-key": "${{ secrets.OPENCODE_API_KEY }}",
          "github-token": "${{ secrets.GITHUB_TOKEN }}",
          "reviewer-id": "${{ matrix.id }}",
          focus: "${{ matrix.focus }}",
          "allow-shell": "true",
          "setup-command": "npm ci --ignore-scripts",
          "max-findings": 10,
          "severity-threshold": "medium",
        },
      },
    ]);
  });
});
