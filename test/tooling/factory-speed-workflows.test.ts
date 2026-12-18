import { readFileSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import { describe, expect, it } from "vitest";

type Step = { run?: string; uses?: string; with?: Record<string, unknown>; if?: string };
type Workflow = {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, { "timeout-minutes"?: number; permissions?: Record<string, string>; steps: Step[] }>;
};
const load = (file: string) => loadYaml(readFileSync(file, "utf8")) as Workflow;
const PINNED = /@[0-9a-f]{40}\b/;

describe("factory speed workflows", () => {
  it("runs sabotage in its own PR workflow, not inside CI or on the review path", () => {
    const ci = load(".github/workflows/ci.yml");
    const sabotage = load(".github/workflows/sabotage.yml");
    const review = load(".github/workflows/opencode-pr-review.yml");
    expect(Object.keys(ci.jobs)).not.toContain("sabotage");
    expect(sabotage.on).toEqual({
      pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review"] },
    });
    expect(sabotage.permissions).toEqual({ contents: "read" });
    // The review starts on CI completion, and CI no longer waits for sabotage.
    expect(review.on.workflow_run).toEqual({ workflows: ["CI"], types: ["completed"] });
    const job = Object.values(sabotage.jobs)[0];
    expect(job["timeout-minutes"]).toBe(60);
    const runAt = job.steps.findIndex((step) => step.run?.includes("verify -- sabotage --diff"));
    const uploadAt = job.steps.findIndex((step) => step.with?.name === "run-result-sabotage");
    expect(runAt).toBeGreaterThan(-1);
    expect(uploadAt).toBeGreaterThan(runAt);
    expect(job.steps[uploadAt].if).toBe("always()");
  });

  it("runs CodeQL weekly and by hand only, with pinned actions", () => {
    const codeql = load(".github/workflows/codeql.yml");
    expect(Object.keys(codeql.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(codeql.on).not.toHaveProperty("push");
    expect(codeql.on).not.toHaveProperty("pull_request");
    const job = Object.values(codeql.jobs)[0];
    expect(job.permissions).toEqual({ actions: "read", contents: "read", "security-events": "write" });
    for (const step of job.steps) if (step.uses) expect(step.uses).toMatch(PINNED);
    expect(job.steps.some((step) => step.uses?.includes("codeql-action/analyze@"))).toBe(true);
  });
});
