import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkRefactor,
  checkRemoval,
  computedTests,
  proveComputed,
  extractWitnessBlock,
  extractWitnessBlocks,
  parseWitnessBlock,
  validateWitnessSpec,
  witnessDecision,
  formatWitnessBlock,
  guarded,
  recordCrash,
  recordWitness,
  upsertWitnessBlock,
} from "../../scripts/witness-from-pr.mjs";

const CLI = path.resolve("scripts/witness-from-pr.mjs");

describe("witness-from-pr", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "witness-pr-"));
    mkdirSync(path.join(root, "test"), { recursive: true });
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "test", "a.test.ts"), "export {};\n");
    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reads an HTML comment block and a fenced block", () => {
    expect(extractWitnessBlock("<!-- witness\ntest: test/a.test.ts\n-->")).toContain(
      "test: test/a.test.ts",
    );
    expect(extractWitnessBlock("```witness\ntest: test/a.test.ts\n```")).toContain(
      "test: test/a.test.ts",
    );
  });

  it("skips a PR with no witness block and no behavior label", () => {
    expect(witnessDecision({ body: "no evidence here", labels: [], root })).toMatchObject({
      action: "skip",
    });
  });

  it("fails a behavior PR with no witness block", () => {
    expect(witnessDecision({ body: "no evidence here", labels: ["behavior"], root })).toMatchObject({
      action: "fail",
    });
  });

  it("skips an empty template block unless the behavior label is set", () => {
    const body = "<!-- witness\n\n-->";
    expect(witnessDecision({ body, labels: [], root })).toMatchObject({ action: "skip" });
    expect(witnessDecision({ body, labels: ["behavior"], root })).toMatchObject({ action: "fail" });
  });

  it("accepts one test file and several sources", () => {
    writeFileSync(path.join(root, "src", "b.ts"), "export const b = 2;\n");
    const decision = witnessDecision({
      body: "<!-- witness\ntest: test/a.test.ts\nsrc: src/a.ts\nsrc: src/b.ts\n-->",
      labels: [],
      root,
    });
    expect(decision).toMatchObject({
      action: "run",
      spec: { testFile: "test/a.test.ts", sources: ["src/a.ts", "src/b.ts"] },
    });
    if (decision.action !== "run") throw new Error("expected a run decision");
    expect(decision.spec.sources).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("ignores a base chosen by the PR", () => {
    const decision = witnessDecision({
      body: "<!-- witness\ntest: test/a.test.ts\nsrc: src/a.ts\nbase: HEAD~5\n-->",
      labels: [],
      root,
    });
    expect(decision).toMatchObject({ action: "run" });
    if (decision.action !== "run") throw new Error("expected a run decision");
    expect(decision.spec).not.toHaveProperty("base");
  });

  it("rejects a command instead of a test file", () => {
    const decision = witnessDecision({
      body: "<!-- witness\ntest: npm run verify -- check --no-app --coverage\nsrc: src/a.ts\n-->",
      labels: [],
      root,
    });
    expect(decision.action).toBe("fail");
    if (decision.action !== "fail") throw new Error("expected a fail decision");
    expect(decision.reason).toContain("outside test/");
  });

  it("rejects missing files and paths outside the repo", () => {
    for (const block of [
      "test: test/missing.test.ts\nsrc: src/a.ts",
      "test: test/a.test.ts\nsrc: src/missing.ts",
      "test: test/a.test.ts\nsrc: ../src/a.ts",
      "test: /etc/passwd\nsrc: src/a.ts",
    ]) {
      expect(validateWitnessSpec(parseWitnessBlock(block), root).length).toBeGreaterThan(0);
    }
  });

  it("rejects two test files and unknown keys", () => {
    expect(
      validateWitnessSpec(
        parseWitnessBlock("test: test/a.test.ts\ntest: test/b.test.ts\nsrc: src/a.ts"),
        root,
      ),
    ).toContain("name exactly one test file");
    expect(validateWitnessSpec(parseWitnessBlock("nope: value"), root)).toContain(
      'unknown key "nope"',
    );
  });

  it("uses a filled block after the empty template block", () => {
    const body = [
      "<!-- witness",
      "# test: test/example.test.ts",
      "# src: src/example.ts",
      "-->",
      "",
      "<!-- witness",
      "test: test/a.test.ts",
      "src: src/a.ts",
      "-->",
    ].join("\n");
    expect(witnessDecision({ body, labels: [], root, changedFiles: ["src/a.ts"] })).toMatchObject({
      action: "run",
    });
  });

  it("rejects several different filled blocks", () => {
    const body = [
      "<!-- witness",
      "test: test/a.test.ts",
      "src: src/a.ts",
      "-->",
      "<!-- witness",
      "test: test/a.test.ts",
      "src: src/b.ts",
      "-->",
    ].join("\n");
    expect(witnessDecision({ body, labels: [], root, changedFiles: ["src/a.ts"] })).toMatchObject({
      action: "fail",
    });
  });

  it("computes the witness from the diff when a test changed and there is no block", () => {
    const decision = witnessDecision({ body: "none", labels: [], root, changedFiles: ["src/a.ts", "test/a.test.ts", "test/manifest.json"] });
    expect(decision).toMatchObject({ action: "computed", tests: ["test/a.test.ts"], sources: ["src/a.ts"] });
    // A test file that was deleted, a manifest, or a non-test file is not a candidate.
    expect(computedTests(["test/gone.test.ts", "test/manifest.json", "test/helpers/x.ts", "test/a.test.ts"], root)).toEqual(["test/a.test.ts"]);
  });

  it("still fails when no test changed, and a block still wins over the computed witness", () => {
    expect(witnessDecision({ body: "none", labels: [], root, changedFiles: ["src/a.ts"] })).toMatchObject({ action: "fail" });
    const body = "<!-- witness\ntest: test/a.test.ts\nsrc: src/a.ts\n-->";
    expect(witnessDecision({ body, labels: [], root, changedFiles: ["src/a.ts", "test/a.test.ts"] })).toMatchObject({ action: "run" });
  });

  it("falls back to one source file at a time, and fails when no combination is red", () => {
    const calls: string[] = [];
    const run = (test: string, sources: string[]) => { calls.push(`${test}:${sources.join("+")}`); return sources.length === 1 && sources[0] === "src/b.ts" ? 0 : 1; };
    const found = proveComputed({ tests: ["test/a.test.ts"], sources: ["src/a.ts", "src/b.ts"], run });
    expect(found).toMatchObject({ ok: true, test: "test/a.test.ts", sources: ["src/b.ts"] });
    expect(calls).toEqual(["test/a.test.ts:src/a.ts+src/b.ts", "test/a.test.ts:src/a.ts", "test/a.test.ts:src/b.ts"]);
    expect(proveComputed({ tests: ["test/a.test.ts"], sources: ["src/a.ts"], run: () => 1 })).toMatchObject({ ok: false });
  });

  it("requires a witness for a source change unless the PR opts out", () => {
    expect(
      witnessDecision({ body: "none", labels: [], root, changedFiles: ["src/a.ts"] }),
    ).toMatchObject({ action: "fail" });
    expect(
      witnessDecision({
        body: "none",
        labels: [],
        root,
        changedFiles: ["src/vendor/fflate.js"],
      }),
    ).toMatchObject({ action: "fail" });
    expect(
      witnessDecision({
        body: "none",
        labels: [],
        root,
        changedFiles: ["src/café.ts"],
      }),
    ).toMatchObject({ action: "fail" });
    expect(
      witnessDecision({
        body: "none",
        labels: ["no-behavior-change"],
        root,
        changedFiles: ["src/a.ts"],
      }),
    ).toMatchObject({ action: "refactor" });
    expect(
      witnessDecision({ body: "none", labels: [], root, changedFiles: ["docs/a.md"] }),
    ).toMatchObject({ action: "skip" });
  });

  it("accepts a scripts/ source path", () => {
    mkdirSync(path.join(root, "scripts", "eval"), { recursive: true });
    writeFileSync(path.join(root, "scripts", "eval", "compare.ts"), "export {};\n");
    const decision = witnessDecision({
      body: "<!-- witness\ntest: test/a.test.ts\nsrc: scripts/eval/compare.ts\n-->",
      labels: [],
      root,
      changedFiles: ["scripts/eval/compare.ts"],
    });
    expect(decision).toMatchObject({ action: "run" });
  });

  it("accepts a source the PR deletes, and rejects a missing one it does not", () => {
    const body = "<!-- witness\ntest: test/a.test.ts\nsrc: src/agent/tool-budget.ts\nsrc: src/a.ts\n-->";
    expect(
      witnessDecision({ body, labels: [], root, changedFiles: ["src/agent/tool-budget.ts", "src/a.ts"] }),
    ).toMatchObject({ action: "run" });
    expect(witnessDecision({ body, labels: [], root, changedFiles: ["src/a.ts"] })).toMatchObject({
      action: "fail",
    });
  });

  it("still rejects a source outside src/ and scripts/", () => {
    writeFileSync(path.join(root, "README.md"), "x\n");
    const decision = witnessDecision({
      body: "<!-- witness\ntest: test/a.test.ts\nsrc: README.md\n-->",
      labels: [],
      root,
      changedFiles: ["README.md"],
    });
    expect(decision).toMatchObject({ action: "fail" });
  });

  it("parses a removal witness and validates its paths", () => {
    const body = "<!-- witness\nkind: removal\ngone: src/plan.ts\nabsent: agentic-chat:toggle-plan\n-->";
    expect(
      witnessDecision({ body, labels: [], root, changedFiles: ["src/plan.ts"] }),
    ).toMatchObject({ action: "removal", spec: { gone: ["src/plan.ts"], absent: ["agentic-chat:toggle-plan"] } });
    // A gone path the PR does not delete proves nothing.
    expect(witnessDecision({ body, labels: [], root, changedFiles: ["src/a.ts"] })).toMatchObject({
      action: "fail",
    });
    // A removal witness with nothing to check is invalid.
    expect(
      witnessDecision({ body: "<!-- witness\nkind: removal\n-->", labels: [], root, changedFiles: ["src/a.ts"] }),
    ).toMatchObject({ action: "fail" });
    expect(validateWitnessSpec(parseWitnessBlock("kind: sideways"), root)).toContain(
      'kind must be "test" or "removal", got "sideways"',
    );
  });

  it("checks a removal against the base and the head", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-removal-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "src", "plan.ts"), "export const id = 'agentic-chat:toggle-plan';\n");
      writeFileSync(path.join(repo, "src", "main.ts"), "import './plan';\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      rmSync(path.join(repo, "src", "plan.ts"));
      writeFileSync(path.join(repo, "src", "main.ts"), "export {};\n");
      git("add", "-A");
      git("commit", "-m", "remove plan");

      const pass = checkRemoval({
        base,
        cwd: repo,
        spec: { ...parseWitnessBlock("kind: removal\ngone: src/plan.ts\nabsent: agentic-chat:toggle-plan") },
      });
      expect(pass.verdict).toBe("PASS");

      const fail = checkRemoval({
        base,
        cwd: repo,
        spec: { ...parseWitnessBlock("kind: removal\ngone: src/main.ts\nabsent: never-existed") },
      });
      expect(fail.verdict).toBe("FAIL");
      expect(fail.results.map((result) => result.ok)).toEqual([false, false]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("accepts a non-TypeScript source under src/", () => {
    writeFileSync(path.join(root, "src", "vendor.js"), "export const a = 1;\n");
    expect(
      witnessDecision({
        body: "<!-- witness\ntest: test/a.test.ts\nsrc: src/vendor.js\n-->",
        labels: [],
        root,
      }),
    ).toMatchObject({ action: "run" });
  });

  it("exits non-zero for invalid evidence and a missing base", () => {
    const env = { ...process.env, PR_BODY: "no block", PR_LABELS: "", BASE_SHA: "HEAD" };
    const skipped = spawnSync(process.execPath, [CLI], { cwd: process.cwd(), env, encoding: "utf8" });
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.stdout).toContain("skipped");

    const invalid = spawnSync(process.execPath, [CLI], {
      cwd: process.cwd(),
      env: {
        ...env,
        PR_BODY:
          "<!-- witness\ntest: npm run verify -- check --no-app --coverage\nsrc: src/agent/agent-service.ts\n-->",
      },
      encoding: "utf8",
    });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("outside test/");

    const missingBase = spawnSync(process.execPath, [CLI], {
      cwd: process.cwd(),
      env: { ...env, BASE_SHA: "" },
      encoding: "utf8",
    });
    expect(missingBase.status).toBe(1);
    expect(missingBase.stderr).toContain("BASE_SHA");
  });

  it("writes the result the sticky numbers comment reads (logs/witness/ci/witness.json)", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-record-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "src", "gone.ts"), "export const a = 1;\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      const recorded = () => JSON.parse(readFileSync(path.join(repo, "logs", "witness", "ci", "witness.json"), "utf8"));
      const run = (body: string, baseSha = base) =>
        spawnSync(process.execPath, [CLI], { cwd: repo, env: { ...process.env, PR_BODY: body, PR_LABELS: "", BASE_SHA: baseSha }, encoding: "utf8" });

      expect(run("no block").status).toBe(0);
      expect(recorded()).toMatchObject({ state: "skipped" });

      const invalid = run("<!-- witness\ntest: not-a-test\nsrc: src/x.ts\n-->");
      expect(invalid.status).toBe(1);
      expect(recorded()).toMatchObject({ state: "FAIL" });
      expect(recorded().reason).toContain("outside test/");

      git("rm", "-q", "src/gone.ts");
      git("commit", "-m", "remove");
      expect(run("<!-- witness\nkind: removal\ngone: src/gone.ts\n-->").status).toBe(0);
      expect(recorded()).toMatchObject({ state: "PASS" });
      expect(recorded().reason).toContain("gone: src/gone.ts");

      // A pure refactor: the label proves it (no existing test changed).
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "src", "other.ts"), "export const b = 1;\n");
      writeFileSync(path.join(repo, ".git", "info", "exclude"), "logs/\n"); // the earlier runs left logs/witness/ci/witness.json
      git("add", ".");
      git("commit", "-m", "add");
      const refactor = spawnSync(process.execPath, [CLI], { cwd: repo, env: { ...process.env, PR_BODY: "none", PR_LABELS: "no-behavior-change", BASE_SHA: base }, encoding: "utf8" });
      expect(refactor.stderr + refactor.stdout).toContain("no-behavior-change PASS");
      expect(refactor.status).toBe(0);
      expect(recorded()).toMatchObject({ state: "PASS" });
      expect(recorded().reason).toContain("no-behavior-change");

      // An unproven label (a change outside src/, test/, docs/) is recorded as FAIL, and so is a removal that did not happen.
      writeFileSync(path.join(repo, "package.json"), "{}\n");
      git("add", ".");
      git("commit", "-m", "package");
      const unproven = spawnSync(process.execPath, [CLI], { cwd: repo, env: { ...process.env, PR_BODY: "none", PR_LABELS: "no-behavior-change", BASE_SHA: base }, encoding: "utf8" });
      expect(unproven.status).toBe(1);
      expect(recorded()).toMatchObject({ state: "FAIL" });
      expect(run("<!-- witness\nkind: removal\ngone: src/other.ts\n-->").status).toBe(1);
      expect(recorded()).toMatchObject({ state: "FAIL" });
      expect(recorded().reason).toContain("src/other.ts");

      // A file, a link or a folder the PR left at the result path is replaced, not written through.
      const target = path.join(repo, "logs", "witness", "ci", "witness.json");
      rmSync(target);
      mkdirSync(target);
      writeFileSync(path.join(target, "witness.json"), JSON.stringify({ state: "PASS", reason: "planted" }));
      expect(run("no block", "").status).toBe(1); // no BASE_SHA: fail() records
      expect(recorded()).toMatchObject({ state: "FAIL" });
      expect(recorded().reason).not.toBe("planted");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("a crash is recorded as FAIL, and a blocked record path does not hide the crash", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "witness-crash-"));
    try {
      recordCrash(new Error("boom"), dir);
      expect(JSON.parse(readFileSync(path.join(dir, "witness.json"), "utf8"))).toEqual({ state: "FAIL", reason: "the witness job crashed: boom" });
      const blocked = path.join(dir, "blocked");
      writeFileSync(blocked, "a file where the folder should be");
      expect(() => recordCrash("late", path.join(blocked, "inner"))).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records the computed and the declared witness as the verifier decides (a stand-in verifier next to a copy of the script)", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "witness-verifier-"));
    try {
      const scripts = path.join(root, "tool", "scripts");
      cpSync("scripts", scripts, { recursive: true });
      const repo = path.join(root, "repo");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      mkdirSync(path.join(repo, "test"), { recursive: true });
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "export {};\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "export const t = 1;\n");
      git("add", ".");
      git("commit", "-m", "change");
      git("config", "core.excludesFile", "/dev/null");
      writeFileSync(path.join(repo, ".git", "info", "exclude"), "logs/\n");
      const recorded = () => JSON.parse(readFileSync(path.join(repo, "logs", "witness", "ci", "witness.json"), "utf8"));
      const run = (exitCode: number, body: string) => {
        writeFileSync(path.join(scripts, "verify-witness.mjs"), `process.exit(${exitCode});\n`);
        return spawnSync(process.execPath, [path.join(scripts, "witness-from-pr.mjs")], { cwd: repo, env: { ...process.env, PR_BODY: body, PR_LABELS: "", BASE_SHA: base }, encoding: "utf8" });
      };
      const declared = "<!-- witness\ntest: test/a.test.ts\nsrc: src/a.ts\n-->";

      expect(run(0, "").status).toBe(0);
      expect(recorded()).toMatchObject({ state: "PASS", reason: "computed from the diff" });
      expect(recorded().block).toContain("test/a.test.ts");
      expect(recorded().block).toContain("src/a.ts");
      expect(run(1, "").status).toBe(1);
      expect(recorded()).toMatchObject({ state: "FAIL" });
      expect(recorded().reason).toContain("no test fails");
      expect(recorded().block).toBeUndefined();

      expect(run(0, declared).status).toBe(0);
      expect(recorded()).toMatchObject({ state: "PASS", reason: "declared in the PR body" });
      expect(recorded().block).toContain("src/a.ts");
      expect(run(1, declared).status).toBe(1);
      expect(recorded()).toMatchObject({ state: "FAIL", reason: "declared in the PR body" });
      expect(recorded().block).toContain("test/a.test.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("guarded records a crash as FAIL and throws it again", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "witness-guarded-"));
    try {
      expect(() => guarded(() => { throw new Error("kaboom"); }, dir)).toThrow("kaboom");
      expect(JSON.parse(readFileSync(path.join(dir, "witness.json"), "utf8"))).toMatchObject({ state: "FAIL", reason: expect.stringContaining("kaboom") });
      expect(() => guarded(() => undefined, dir)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recordWitness keeps the generated block and omits it when there is none", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "witness-record-"));
    try {
      const block = formatWitnessBlock({ testFile: "test/a.test.ts", sources: ["src/a.ts"] });
      recordWitness("PASS", "computed from the diff", block, dir);
      expect(JSON.parse(readFileSync(path.join(dir, "witness.json"), "utf8"))).toEqual({ state: "PASS", reason: "computed from the diff", block });
      recordWitness("FAIL", "no test fails", undefined, dir);
      expect(JSON.parse(readFileSync(path.join(dir, "witness.json"), "utf8"))).toEqual({ state: "FAIL", reason: "no test fails" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the verifier next to itself, not the one in the measured checkout", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-trusted-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      mkdirSync(path.join(repo, "test"), { recursive: true });
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "export {};\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      // The PR plants its own verifier that always reports success.
      mkdirSync(path.join(repo, "scripts"), { recursive: true });
      writeFileSync(
        path.join(repo, "scripts", "verify-witness.mjs"),
        'console.log("PLANTED VERIFIER"); process.exit(0);\n',
      );
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
      git("add", ".");
      git("commit", "-m", "change");

      const result = spawnSync(process.execPath, [CLI], {
        cwd: repo,
        env: {
          ...process.env,
          PR_BODY: "<!-- witness\ntest: test/a.test.ts\nsrc: src/a.ts\n-->",
          PR_LABELS: "",
          BASE_SHA: base,
        },
        encoding: "utf8",
      });
      expect(result.stdout).not.toContain("PLANTED VERIFIER");
      expect(result.stdout).toContain("verify-witness:");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("proves a no-behavior-change label: tests unchanged, or an identical bundle", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-refactor-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      mkdirSync(path.join(repo, "test"), { recursive: true });
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "expect(a).toBe(1);\n");
      writeFileSync(path.join(repo, "test", "manifest.json"), "{}\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      const commit = (file: string, text: string) => {
        writeFileSync(path.join(repo, file), text);
        git("add", ".");
        git("commit", "-m", file);
      };
      // A fake build: the "bundle" is src/a.ts with comments removed.
      const bundle = (dir: string) =>
        execFileSync("git", ["-C", dir, "show", "HEAD:src/a.ts"]).toString().replace(/\/\/.*$/gm, "").trim();

      // 1. A refactor that adds a test and edits the manifest: existing tests unchanged.
      commit("src/a.ts", "export const a = 1; // renamed\n");
      commit("test/b.test.ts", "expect(1).toBe(1);\n");
      commit("test/manifest.json", "{\"b\": 1}\n");
      expect(checkRefactor({ base, cwd: repo, bundle })).toMatchObject({ verdict: "PASS", route: "tests-unchanged" });

      // 2. It edits an existing test, but the bundle is byte-identical.
      commit("test/a.test.ts", "expect(a).toBe(1); // tidy\n");
      expect(checkRefactor({ base, cwd: repo, bundle })).toMatchObject({ verdict: "PASS", route: "bundle-identical" });

      // 3. It edits an existing test and the bundle changed: not proven.
      commit("src/a.ts", "export const a = 2;\n");
      const changed = checkRefactor({ base, cwd: repo, bundle });
      expect(changed).toMatchObject({ verdict: "FAIL", route: "bundle-changed" });
      expect(changed.reason).toContain("witness");

      // 4. A build input changed: the bundle hash proves nothing.
      commit("package.json", "{}\n");
      expect(checkRefactor({ base, cwd: repo, bundle })).toMatchObject({ verdict: "FAIL", route: "outside-scope" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not let a test or build config change ride the tests-unchanged route", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-refactor-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(repo, "vitest.config.ts"), "export default {};\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
      writeFileSync(path.join(repo, "vitest.config.ts"), "export default { test: { include: [] } };\n");
      git("add", ".");
      git("commit", "-m", "refactor and skip every test");
      expect(checkRefactor({ base, cwd: repo, bundle: () => "same" })).toMatchObject({ verdict: "FAIL", route: "outside-scope" });
      // CI config or a runner script decides what runs, too.
      for (const file of [".github/workflows/ci.yml", "scripts/run-e2e.ts"]) {
        git("reset", "-q", "--hard", base);
        mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        writeFileSync(path.join(repo, file), "changed\n");
        writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
        git("add", ".");
        git("commit", "-q", "-m", file);
        expect(checkRefactor({ base, cwd: repo, bundle: () => "same" }), file).toMatchObject({ verdict: "FAIL", route: "outside-scope" });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("builds the real bundle of each side with the build script", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-refactor-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      for (const dir of ["src", "test", "scripts", "node_modules"]) mkdirSync(path.join(repo, dir), { recursive: true });
      writeFileSync(path.join(repo, ".gitignore"), "node_modules/\nwitness-bundle.js\n");
      // A stand-in build: the bundle is src/a.ts without comments.
      writeFileSync(
        path.join(repo, "scripts", "build.mjs"),
        [
          'import { readFileSync, writeFileSync, existsSync } from "node:fs";',
          'if (!existsSync("node_modules")) throw new Error("no node_modules");',
          'writeFileSync(process.env.AGENTIC_CHAT_OUTFILE, readFileSync("src/a.ts", "utf8").replace(/\\/\\/.*$/gm, "").trim());',
          "",
        ].join("\n"),
      );
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "expect(a).toBe(1);\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1; // tidy\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "expect(a).toBe(1); // tidy\n");
      git("add", ".");
      git("commit", "-m", "refactor");
      expect(checkRefactor({ base, cwd: repo })).toMatchObject({ verdict: "PASS", route: "bundle-identical" });
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
      git("add", ".");
      git("commit", "-m", "behavior change");
      expect(checkRefactor({ base, cwd: repo })).toMatchObject({ verdict: "FAIL", route: "bundle-changed" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("builds the base side at the merge-base, so new commits on main do not count", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-refactor-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init", "-b", "main");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      mkdirSync(path.join(repo, "test"), { recursive: true });
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 1;\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "expect(a).toBe(1);\n");
      git("add", ".");
      git("commit", "-m", "fork point");
      git("checkout", "-q", "-b", "pr");
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1; // tidy\n");
      writeFileSync(path.join(repo, "test", "a.test.ts"), "expect(a).toBe(1); // tidy\n");
      git("add", ".");
      git("commit", "-m", "pr refactor");
      git("checkout", "-q", "main");
      writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 2;\n");
      git("add", ".");
      git("commit", "-m", "main moves on");
      const baseTip = git("rev-parse", "HEAD").toString().trim();
      git("checkout", "-q", "pr");
      const bundle = (dir: string) =>
        ["src/a.ts", "src/b.ts"]
          .map((file) => execFileSync("git", ["-C", dir, "show", `HEAD:${file}`]).toString().replace(/\/\/.*$/gm, "").trim())
          .join("\n");
      expect(checkRefactor({ base: baseTip, cwd: repo, bundle })).toMatchObject({ verdict: "PASS", route: "bundle-identical" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("exits non-zero when a source change has no witness", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-cli-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();
      writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
      git("add", ".");
      git("commit", "-m", "change");

      const result = spawnSync(process.execPath, [CLI], {
        cwd: repo,
        env: { ...process.env, PR_BODY: "none", PR_LABELS: "", BASE_SHA: base },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("changes src/a.ts");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("detects a non-ASCII JavaScript source and a move out of src/", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "witness-cli-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
      git("init");
      git("config", "user.email", "witness@example.test");
      git("config", "user.name", "Witness Test");
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "src", "café.js"), "export const a = 1;\n");
      writeFileSync(path.join(repo, "src", "move.ts"), "export const b = 1;\n");
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD").toString().trim();

      writeFileSync(path.join(repo, "src", "café.js"), "export const a = 2;\n");
      git("add", ".");
      git("commit", "-m", "change non-ascii");
      const nonAscii = spawnSync(process.execPath, [CLI], {
        cwd: repo,
        env: { ...process.env, PR_BODY: "none", PR_LABELS: "", BASE_SHA: base },
        encoding: "utf8",
      });
      expect(nonAscii.status, nonAscii.stderr).toBe(1);
      expect(nonAscii.stderr).toContain("changes src/café.js");

      const moveBase = git("rev-parse", "HEAD").toString().trim();
      mkdirSync(path.join(repo, "docs"), { recursive: true });
      git("mv", "src/move.ts", "docs/move.ts");
      git("commit", "-m", "move out of src");
      const moved = spawnSync(process.execPath, [CLI], {
        cwd: repo,
        env: { ...process.env, PR_BODY: "none", PR_LABELS: "", BASE_SHA: moveBase },
        encoding: "utf8",
      });
      expect(moved.status, moved.stderr).toBe(1);
      expect(moved.stderr).toContain("changes src/move.ts");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("generated witness block", () => {
  const block = formatWitnessBlock({ testFile: "test/a.test.ts", sources: ["src/a.ts", "src/b.ts"] });

  it("writes a block the parser reads back", () => {
    expect(block).toBe("<!-- witness\ntest: test/a.test.ts\nsrc: src/a.ts\nsrc: src/b.ts\n-->");
    expect(parseWitnessBlock(extractWitnessBlock(block))).toMatchObject({
      testFile: "test/a.test.ts",
      sources: ["src/a.ts", "src/b.ts"],
      errors: [],
    });
  });

  it("replaces every old block in a PR body and keeps the rest", () => {
    const body = "Intro\n\n<!-- witness\ntest: old.test.ts\n-->\n\nMiddle\n\n```witness\ntest: older.test.ts\n```\nEnd";
    const next = upsertWitnessBlock(body, block);
    expect(extractWitnessBlocks(next)).toHaveLength(1);
    expect(next).toContain("Intro");
    expect(next).toContain("Middle");
    expect(next).toContain("End");
    expect(next).toContain(block);
  });

  it("keeps blank lines outside the witness block", () => {
    const body = "Intro\n\n\n\nCode:\n\n<!-- witness\ntest: old.test.ts\n-->\n";
    expect(upsertWitnessBlock(body, block)).toBe(`Intro\n\n\n\nCode:\n\n${block}\n`);
  });

  it("appends the block to a body without one", () => {
    expect(upsertWitnessBlock("Intro", block)).toBe(`Intro\n\n${block}\n`);
    expect(upsertWitnessBlock("", block)).toBe(`${block}\n`);
  });
});
