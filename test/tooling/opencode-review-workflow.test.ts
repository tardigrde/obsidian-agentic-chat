import { readFileSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import { describe, expect, it } from "vitest";

// The opencode-pr-review dogfood workflow (factory v4, B3). It is advisory and
// runs beside the current Agent review: it must start with CI, run from main in
// the Environment that holds the key, pin every action, and never write a
// commit status (a status could block a merge).

type Step = { id?: string; uses?: string; with?: Record<string, string>; run?: string };
type Job = {
  if?: string;
  environment?: string;
  permissions?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; "max-parallel"?: number; matrix: { include: Array<{ id: string; focus: string }> } };
  steps: Step[];
};
type Workflow = {
  on: { workflow_run?: { workflows: string[]; types: string[] }; workflow_dispatch?: unknown; pull_request?: unknown; pull_request_target?: unknown };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};

const file = ".github/workflows/opencode-pr-review.yml";
const wf = loadYaml(readFileSync(file, "utf8")) as Workflow;
const job = wf.jobs.review;
const action = job.steps.find((s) => s.uses?.startsWith("tardigrde/opencode-pr-review@"));

describe("opencode-pr-review workflow", () => {
  it("starts with CI and by hand, never from the PR branch", () => {
    expect(wf.on.workflow_run).toEqual({ workflows: ["CI"], types: ["requested"] });
    expect(wf.on.workflow_dispatch).toBeDefined();
    expect(wf.on.pull_request).toBeUndefined();
    expect(wf.on.pull_request_target).toBeUndefined();
  });

  it("only reviews same-repo PRs, bot PRs excluded; a manual run needs the owner", () => {
    const cond = job.if ?? "";
    expect(cond).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(cond).toContain("github.event.workflow_run.head_repository.id == github.repository_id");
    expect(cond).toContain("renovate/");
    expect(cond).toContain("github.actor_id == github.repository_owner_id");
    expect(cond).toContain("github.triggering_actor == github.actor");
  });

  it("holds the key in the agent-review Environment and reads the model from its variable", () => {
    expect(job.environment).toBe("agent-review");
    expect(action?.with?.["opencode-api-key"]).toBe("${{ secrets.OPENCODE_API_KEY }}");
    expect(action?.with?.model).toBe("${{ vars.OPENCODE_REVIEW_MODEL }}");
  });

  it("runs the action in protected mode with parallel reviewers", () => {
    expect(action?.with?.mode).toBe("protected");
    expect(action?.with?.["reviewer-id"]).toBe("${{ matrix.id }}");
    expect(action?.with?.focus).toBe("${{ matrix.focus }}");
    expect(action?.with?.["allowed-dispatchers"]).toBe("${{ github.repository_owner_id }}");
    expect(job.strategy?.["fail-fast"]).toBe(false);
    expect(job.strategy?.matrix.include.length).toBeGreaterThanOrEqual(2);
  });

  it("is advisory: no status write, read-only contents", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({ contents: "read", "pull-requests": "write" });
  });

  it("pins every action by full SHA", () => {
    for (const s of job.steps) if (s.uses) expect(s.uses, s.uses).toMatch(/@[0-9a-f]{40}$/);
    expect(action).toBeDefined();
  });
});
