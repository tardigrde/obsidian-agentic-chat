import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listTestFiles, loadManifest } from "../../scripts/check-test-manifest.mjs";
import { appNeeded, LENSES, planFor, relatedUnitTests } from "../../scripts/verify-plan.mjs";

const manifest = loadManifest();
const testFiles = listTestFiles(manifest);
const commands = (files: string[]) => planFor(files, manifest, testFiles).steps.map((step) => step.command);

describe("verify plan", () => {
  it("docs only: check plus the docs build", () => {
    expect(commands(["docs/development/testing.md"])).toEqual(["npm run docs:build", "npm run verify -- check"]);
  });

  it("test only: the changed unit test, then check", () => {
    expect(commands(["test/unit/settings/settings.test.ts"])).toEqual([
      "npm run verify -- change test/unit/settings/settings.test.ts",
      "npm run verify -- check",
    ]);
  });

  it("src/ui: related unit tests, check, the full app suite, and mobile", () => {
    const planned = commands(["src/ui/chat-view.ts"]);
    expect(planned[0]).toMatch(/^npm run verify -- change .*test\/unit\/chat-ui\/chat-view-lifecycle\.test\.ts/);
    expect(planned).toContain("npm run verify -- check");
    expect(planned).toContain("npm run verify -- app");
    expect(planned).toContain("npm run verify -- app --mobile");
    expect(planned.indexOf("npm run verify -- check")).toBeLessThan(planned.indexOf("npm run verify -- app"));
    expect(relatedUnitTests("src/ui/session-list-modal.ts", ["test/ui/session-list-modal.test.ts"])).toEqual(["test/ui/session-list-modal.test.ts"]);
  });

  it("src/agent prompt: scripted dogfood and the live eval, marked live", () => {
    const plan = planFor(["src/agent/default-system-prompt.ts"], manifest, testFiles);
    const planned = plan.steps.map((step) => step.command);
    expect(planned).toContain("npm run verify -- app --dogfood");
    const evalStep = plan.steps.find((step) => step.command.startsWith("npm run verify -- eval"));
    expect(evalStep?.live).toBe(true);
    expect(planned.at(-1)).toBe(evalStep?.command);
  });

  it("scripts/: the script's own test, then check; no app", () => {
    expect(commands(["scripts/verify-witness.mjs"])).toEqual([
      "npm run verify -- change test/tooling/verify-witness.test.ts",
      "npm run verify -- check",
    ]);
  });

  it("a deleted spec plans no run of that spec", () => {
    const plan = planFor(["test/e2e/specs/gone.e2e.ts"], manifest, testFiles, () => false);
    expect(plan.steps.map((step) => step.command)).not.toContain("npm run verify -- app test/e2e/specs/gone.e2e.ts");
  });

  it("package.json: check plus the full app suite", () => {
    expect(commands(["package.json"])).toEqual(["npm run verify -- check", "npm run verify -- app"]);
  });

  it("an unknown src/ path never plans less than unit + app", () => {
    const planned = commands(["src/brand-new-area/thing.ts"]);
    expect(planned).toEqual(expect.arrayContaining(["npm run verify -- check", "npm run verify -- app"]));
  });

  it("a big change proposes chaos explore, never runs it", () => {
    const files = Array.from({ length: 15 }, (_, index) => `src/agent/file-${index}.ts`);
    const plan = planFor(files, manifest, testFiles);
    expect(plan.proposals[0]).toContain("verify -- explore");
    expect(plan.steps.map((step) => step.command).some((cmd) => cmd.includes("explore"))).toBe(false);
  });

  it("suggests a short random run for a UI or session change, and for nothing else", () => {
    const suggestions = (files: string[]) => planFor(files, manifest, testFiles).proposals.join("\n");
    expect(suggestions(["src/ui/chat-view.ts"])).toContain("npm run verify -- explore --max-steps 200");
    expect(suggestions(["src/session/session-store.ts"])).toContain("npm run verify -- explore --max-steps 200");
    expect(suggestions(["src/agent/decide.ts"])).toBe("");
    expect(suggestions(["docs/development/testing.md"])).toBe("");
    expect(planFor(["src/ui/chat-view.ts"], manifest, testFiles).steps.some((step) => step.command.includes("explore"))).toBe(false);
  }, 30_000);

  it("names the design lenses that match the diff, and none for docs", () => {
    const lenses = (files: string[]) => (planFor(files, manifest, testFiles).lenses ?? []).map((lens) => lens.heading);
    expect(lenses(["src/session/session-store.ts"])).toContain("Writes: run twice, crash halfway");
    expect(lenses(["src/ui/chat-view.ts"])).toContain("Experience first");
    expect(planFor(["docs/development/testing.md"], manifest, testFiles).lenses).toEqual([]);
  }, 30_000);

  it("points every lens at a heading that exists in lenses.md", () => {
    const doc = readFileSync("docs/development/lenses.md", "utf8");
    const lenses = LENSES ?? [];
    expect(lenses.length).toBeGreaterThan(0);
    for (const lens of lenses) expect(doc).toContain(`## ${lens.heading}\n`);
  });

  it("relates a source file to unit tests by name", () => {
    expect(relatedUnitTests("src/ui/chat-view.ts", ["test/unit/chat-ui/chat-view-tabs.test.ts", "test/unit/chat-ui/chat-tab-state.test.ts"])).toEqual([
      "test/unit/chat-ui/chat-view-tabs.test.ts",
    ]);
  });

  it("schedules eval-decisions for Auto-mode and decision-eval changes, and app for .scenario.ts files", () => {
    expect(commands(["src/agent/auto-judge.ts"])).toContain("npm run eval:decisions -- --env-file .env");
    expect(commands(["scripts/eval/decision-core.ts"])).toContain("npm run eval:decisions -- --env-file .env");
    expect(commands(["test/e2e/scenarios/auto-mode.scenario.ts"])).toContain("npm run verify -- app");
  });

  it("plans every actionable triggered group in test/manifest.json", () => {
    const samplePathFor = (glob: string): string =>
      glob
        .replace(/\/\*\*$/, "/sample.ts")
        .replace(/\*\*\/\*/g, "sample")
        .replace(/\*\*/g, "sample")
        .replace(/\*/g, "sample");
    const nonCheckGroups = manifest.groups.filter(
      (group: { id: string; tier: string; triggers: string[] }) =>
        group.triggers.length > 0 && !group.id.startsWith("unit-") && group.id !== "acceptance",
    );
    for (const group of nonCheckGroups) {
      const sample = samplePathFor(group.triggers[0]);
      const planned = commands([sample]);
      const expectedPrefix = group.command.split(" <")[0].trim();
      const matched = planned.some((cmd) => cmd === expectedPrefix || cmd.startsWith(`${expectedPrefix} `) || (group.id === "app-smoke" && cmd === "npm run verify -- app"));
      expect(matched, `group ${group.id} (trigger ${group.triggers[0]} -> ${sample}) not planned in ${JSON.stringify(planned)}`).toBe(true);
    }
  }, 15_000);
});

describe("appNeeded (CI skips the real-Obsidian jobs only for a docs-only diff)", () => {
  it("skips the app only when every changed file is documentation", () => {
    expect(appNeeded(["docs/development/trust.md", "README.md", "docs/.vitepress/config.mts"])).toBe(false);
    expect(appNeeded([".agents/skills/app/SKILL.md"])).toBe(false);
  });

  it("prints app=false for CI only when the diff since the base is docs only", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "plan-app-needed-"));
    const script = path.resolve("scripts/verify-plan.mjs");
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "plan@example.test");
      git("config", "user.name", "Plan Test");
      mkdirSync(path.join(repo, "docs"), { recursive: true });
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "docs", "a.md"), "a\n");
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      git("add", ".");
      git("commit", "-q", "-m", "base");
      const base = git("rev-parse", "HEAD");
      const appNeededSince = () =>
        spawnSync(process.execPath, [script, "--app-needed", "--base", base], { cwd: repo, encoding: "utf8" }).stdout.trim();

      writeFileSync(path.join(repo, "docs", "a.md"), "b\n");
      git("commit", "-q", "-am", "docs");
      expect(appNeededSince()).toBe("app=false");

      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
      git("commit", "-q", "-am", "code");
      expect(appNeededSince()).toBe("app=true");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("runs the app for anything else, and for an empty or unknown diff", () => {
    for (const files of [["src/main.ts"], ["docs/a.md", "styles.css"], ["test/e2e/specs/x.e2e.ts"], ["package.json"], [".github/workflows/ci.yml"], ["manifest.json"], []]) {
      expect(appNeeded(files), files.join(",")).toBe(true);
    }
  });
});
