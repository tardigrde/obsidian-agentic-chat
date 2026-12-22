import { readFileSync, readdirSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import { describe, expect, it } from "vitest";
import { modelPassed, runsFor, selectModels, TEAR_DIR } from "../../scripts/tear.mjs";

interface Workflow {
  jobs: Record<string, { needs?: string | string[]; if?: string; strategy?: { matrix?: { shard?: number[] } }; steps: Array<{ run?: string }> }>;
}
const workflow = (name: string) => loadYaml(readFileSync(`.github/workflows/${name}`, "utf8")) as Workflow;

describe("tear runner", () => {
  it("runs every committed model, or only those named", () => {
    const files = readdirSync(TEAR_DIR);
    expect(selectModels(files)).toEqual([
      "approval.tear.ts",
      "compaction-rewind.tear.ts",
      "oauth-callback.tear.ts",
      "report-delivery.tear.ts",
      "rewind.tear.ts",
      "script-run.tear.ts",
      "session-concurrent.tear.ts",
      "session.tear.ts",
      "settings-store.tear.ts",
      "steering.tear.ts",
      "usage-rewind.tear.ts",
    ]);
    expect(selectModels(files, ["steering"])).toEqual(["steering.tear.ts"]);
    expect(runsFor("session.tear.ts")).toBe(200);
  });

  it("fails a run that executed nothing or exited non-zero", () => {
    expect(modelPassed(0, "PASS test x — 100/100 passed, 0 failed")).toBe(true);
    expect(modelPassed(0, "PASS (masked) test x — 60/60 passed, 0 failed")).toBe(true);
    expect(modelPassed(0, "PASS test x — 0/0 passed, 0 failed")).toBe(false);
    expect(modelPassed(1, "FAIL test x — 0/1 passed, 1 failed")).toBe(false);
    expect(modelPassed(0, "")).toBe(false);
  });

  it("CI runs the models in their own job, and a red one marks main red", () => {
    const ci = workflow("ci.yml");
    expect(ci.jobs.tear?.steps.some((step) => step.run?.startsWith("npm run test:tear"))).toBe(true);
    expect(ci.jobs["main-red"]?.needs).toContain("tear");
  });

  it("the nightly corpus is split, and a cancelled shard is reported", () => {
    const nightly = workflow("sabotage-nightly.yml");
    const shards = nightly.jobs.sabotage?.strategy?.matrix?.shard ?? [];
    expect(shards).toEqual([1, 2, 3, 4, 5, 6]);
    expect(nightly.jobs.sabotage?.steps.some((step) => step.run?.includes(`--shard "$SHARD/${shards.length}"`))).toBe(true);
    expect(nightly.jobs.report?.if).toBe("always() && needs.sabotage.result != 'success'");
  });
});
