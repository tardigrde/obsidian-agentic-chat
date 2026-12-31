import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_EXPLORE_CAPS } from "../../scripts/chaos/monkey-core";
import { dogfoodE2eSpawn } from "../../scripts/run-dogfood-e2e";
import { resolveRunE2eOptions } from "../../scripts/run-e2e";
import { LANE_NAMES, RETIRED_LANES, lanes, resolveSpec } from "../../scripts/verify-lanes.mjs";
import { detailFor, parseMocha, parseVitest, stepStatus } from "../../scripts/verify.mjs";

type Step = { label: string; command: string; args: string[]; expectTests: boolean; env?: Record<string, string> };
const build = (name: string, args: string[] = []) => (lanes as Record<string, (a: string[]) => Step[]>)[name](args);
const labels = (steps: Step[]) => steps.map((s) => s.label);

describe("verify lanes", () => {
  it("has exactly the lanes of #393 plus sabotage", () => {
    expect(Object.keys(lanes)).toEqual(LANE_NAMES);
    expect(LANE_NAMES).toEqual(["plan", "check", "change", "app", "live", "eval", "explore", "sabotage", "release"]);
    for (const retired of Object.keys(RETIRED_LANES)) expect(LANE_NAMES).not.toContain(retired);
  });

  it("explore limits the whole step by the agent time plus a post-run allowance, not a fixed 2 hours", () => {
    const timeout = (args: string[]) => (build("explore", args)[0] as unknown as { timeoutMs: number }).timeoutMs;
    const post = 90 * 60 * 1000;
    const fallback = DEFAULT_EXPLORE_CAPS.maxSeconds * 1000 + post;
    expect(timeout([])).toBe(fallback);
    expect(timeout(["--max-seconds", "3600", "--live"])).toBe(3600 * 1000 + post);
    expect(timeout(["--max-seconds", "nope"])).toBe(fallback);
    // chaos-monkey reads only the bare flag, so the lane must ignore the `=` form too.
    expect(timeout(["--max-seconds=7200"])).toBe(fallback);
  });

  it("eval with no arguments prints the core plan and spends nothing", () => {
    const [plain] = build("eval");
    expect(plain.args).toEqual(["--import", "tsx", "scripts/run-tool-use-evals.ts", "--suite", path.join("test/evals/tool-use", "core.eval.json"), "--dry-run"]);
    expect(build("eval", ["--canary"])[0].args).toEqual(expect.arrayContaining(["--canary"]));
    expect(build("eval", ["--canary"])[0].args).not.toContain("--dry-run");
    expect(() => build("eval", ["--suite", "tool-use"])).toThrow(/not a suite/);
  });

  it("routes a tool-use suite by name to the tool-use runner", () => {
    const steps = build("eval", ["--suite=core", "--runs", "3"]);
    expect(steps[0].args).toEqual([
      "--import",
      "tsx",
      "scripts/run-tool-use-evals.ts",
      "--suite",
      path.join("test/evals/tool-use", "core.eval.json"),
      "--runs",
      "3",
    ]);
  });

  it("check keeps the real-app smoke unless --no-app, and --coverage switches the unit step", () => {
    const full = labels(build("check"));
    expect(full.at(-1)).toBe("smoke e2e");
    for (const required of ["secret scan", "circular dependencies", "typecheck", "scripts typecheck", "knip", "test manifest", "doc commands", "skip rule", "css tokens", "unit tests", "witness self-test", "production bundle"]) {
      expect(full).toContain(required);
    }
    // The release bundle boots first (no scripted hook), then the smoke runs
    // on the e2e bundle, which has the scripted-turn hook it needs.
    expect(full.slice(-4)).toEqual(["production boot", "production wire", "e2e bundle", "smoke e2e"]);
    expect(full.indexOf("production bundle")).toBeLessThan(full.indexOf("production boot"));
    const ci = labels(build("check", ["--no-app", "--coverage"]));
    expect(ci).not.toContain("smoke e2e");
    expect(ci).not.toContain("production boot");
    expect(ci).toContain("unit tests + coverage report");
    expect(() => build("check", ["--bogus"])).toThrow(/--no-app/);
    // Moved configs are passed explicitly; bare discovery no longer finds them at the root.
    const byLabel = (label: string) => build("check").find((s) => s.label === label);
    expect(byLabel("unit tests")?.args).toEqual(["run", "--config", "config/vitest.config.ts"]);
    expect(byLabel("lint")?.args).toEqual(["-c", "config/eslint.config.mjs", "."]);
    expect(byLabel("knip")?.args).toEqual(["--no-progress", "--config", "config/knip.json"]);
  });

  it("live lane points vitest at the moved live config", () => {
    expect(build("live")[0].args).toEqual(["run", "--config", "config/vitest.live.config.ts"]);
  });

  it("app resolves bare spec names and has mobile and dogfood modes", () => {
    expect(resolveSpec("smoke")).toBe("test/e2e/specs/smoke.e2e.ts");
    expect(build("app", ["smoke"])[1].args).toContain("test/e2e/specs/smoke.e2e.ts");
    expect(labels(build("app", ["--mobile"]))).toEqual(["e2e bundle", "mobile mobile-viewport.e2e.ts", "mobile acceptance.e2e.ts"]);
    expect(labels(build("app", ["--mobile", "--reuse-bundle"]))).toEqual(["mobile mobile-viewport.e2e.ts", "mobile acceptance.e2e.ts"]);
    // The release gate runs the phone pass of the acceptance scenarios too.
    expect(labels(build("release"))).toEqual(expect.arrayContaining(["mobile viewport", "mobile scenarios", "mobile acceptance"]));
    const prod = build("app", ["--prod"]);
    expect(labels(prod)).toEqual(["production bundle", "production boot", "production wire"]);
    expect(prod[1].args).toEqual(expect.arrayContaining(["--spec", "test/e2e/specs/smoke.e2e.ts", "--mochaOpts.grep"]));
    expect(build("app", ["--dogfood"])[1].args).toEqual(
      expect.arrayContaining(["scripts/run-agentic-evals.ts", "--fail-on-skip", "--run-scripted"]),
    );
  });

  it("app --record runs one recorded scenario that must execute a test, live only when asked", () => {
    const [scripted] = build("app", ["--record", "layout-smoke"]);
    expect(scripted.args).toEqual(["--import", "tsx", "scripts/probe.ts", "--scenario", "layout-smoke"]);
    expect(scripted.expectTests).toBe(true);
    expect((scripted as Step & { mode?: string }).mode).toBe("scripted");
    const [live] = build("app", ["--record", "live-chat", "--live"]);
    expect((live as Step & { mode?: string }).mode).toBe("live");
    expect(live.args).toContain("--live");
    expect(() => build("app", ["--record"])).toThrow(/needs a scenario/);
  });

  it("live sets AGENTIC_CHAT_LIVE for e2e specs", () => {
    const steps = build("live", ["openwebui-live"]);
    expect(steps[1].env).toEqual({ AGENTIC_CHAT_LIVE: "1" });
    expect(steps[1].args).toContain("test/e2e/live/openwebui-live.e2e.ts");
  });

  it(
    "`verify -- eval` exits 0 on a clean checkout without a key and prints the plan",
    () => {
      const result = spawnSync(process.execPath, ["scripts/verify.mjs", "eval"], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, AGENTIC_CHAT_HISTORY: "0", AGENTIC_CHAT_API_KEY: "" },
      });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status, output).toBe(0);
      expect(output).toContain("Tool-use eval plan: core");
      expect(output).toContain("12 case(s) x 3 run(s)");
    },
    60_000,
  );

  it("a retired lane names its replacement", () => {
    const result = spawnSync(process.execPath, ["scripts/verify.mjs", "fast"], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("npm run verify -- check");
  });

  it("parses a vitest summary line with color codes", () => {
    const esc = String.fromCharCode(27);
    const line = `${esc}[2m      Tests ${esc}[22m ${esc}[1m${esc}[32m5290 passed${esc}[39m${esc}[22m${esc}[90m (5290)${esc}[39m`;
    expect(parseVitest(line)).toMatchObject({ passed: 5290, total: 5290 });
  });

  it("parses a mocha summary line with color codes and WDIO worker prefixes", () => {
    const esc = String.fromCharCode(27);
    const line = `${esc}[32m  24 passing${esc}[39m`;
    expect(parseMocha(line)).toMatchObject({ passed: 24, total: 24 });
    expect(parseMocha("[0-0] 3 passing (1.2s)\n[0-1] 2 passing (0.8s)\n")).toMatchObject({ passed: 5, failed: 0, total: 5, kind: "mocha" });
  });

  it("fails a test-bearing step on missing, zero, failing, or spec-only counts", () => {
    const silent = { label: "smoke e2e", code: 0, timedOut: false, expectTests: true, output: "done\n" };
    expect(stepStatus(silent)).toBe("FAIL");
    expect(detailFor(silent, "FAIL")).toBe("exit 0, no test count found");

    const wdioSpecsOnly = { label: "smoke e2e", code: 0, timedOut: false, expectTests: true, output: "Spec Files: 1 passed, 1 total (100% completed)\n" };
    expect(stepStatus(wdioSpecsOnly)).toBe("FAIL");

    const zeroTests = { label: "unit tests", code: 0, timedOut: false, expectTests: true, output: "Tests  0 passed (0)\n" };
    expect(stepStatus(zeroTests)).toBe("FAIL");

    const zeroPassWithFailed = { label: "unit tests", code: 0, timedOut: false, expectTests: true, output: "Tests  0 passed | 1 failed (1)\n" };
    expect(stepStatus(zeroPassWithFailed)).toBe("FAIL");

    const mixedFailed = { label: "unit tests", code: 0, timedOut: false, expectTests: true, output: "Tests  3 passed | 1 failed (4)\n" };
    expect(stepStatus(mixedFailed)).toBe("FAIL");

    const nonTest = { label: "typecheck", code: 0, timedOut: false, expectTests: false, output: "" };
    expect(stepStatus(nonTest)).toBe("PASS");
  });

  it("folds mobile viewport options into scripts/run-e2e.ts and reuses the e2e bundle for dogfood", () => {
    const mobileDefault = resolveRunE2eOptions(["--mobile"], {});
    expect(mobileDefault.wdioArgs).toEqual(["--spec", "test/e2e/specs/mobile-viewport.e2e.ts"]);
    expect(mobileDefault.env).toMatchObject({
      AGENTIC_CHAT_E2E_MOBILE_VIEWPORT: "1",
      AGENTIC_CHAT_E2E_VIEWPORT_WIDTH: "390",
      AGENTIC_CHAT_E2E_VIEWPORT_HEIGHT: "844",
    });

    const mobileCustom = resolveRunE2eOptions(["--spec", "test/e2e/specs/acceptance.e2e.ts", "--mobile"], {
      AGENTIC_CHAT_E2E_VIEWPORT_WIDTH: "412",
    });
    expect(mobileCustom.wdioArgs).toEqual(["--spec", "test/e2e/specs/acceptance.e2e.ts"]);
    expect(mobileCustom.env.AGENTIC_CHAT_E2E_VIEWPORT_WIDTH).toBe("412");

    expect(build("app", ["--mobile"])[1].args).toEqual([
      "--import",
      "tsx",
      "scripts/run-e2e.ts",
      "--spec",
      "test/e2e/specs/mobile-viewport.e2e.ts",
      "--mobile",
    ]);
    expect(build("app", ["--dogfood"])[1].env).toMatchObject({ AGENTIC_CHAT_E2E_REUSE_BUNDLE: "1" });
    expect(dogfoodE2eSpawn(true)).toEqual({ command: process.execPath, args: ["--import", "tsx", "scripts/run-e2e.ts"] });
    expect(dogfoodE2eSpawn(false).args).toEqual(["run", "test:e2e"]);
  });
});

describe("change lane", () => {
  it("runs several files together, or one name pattern", () => {
    expect(build("change", ["test/a.test.ts", "test/b.test.ts"])[0].args).toEqual([
      "run",
      "--config",
      "config/vitest.config.ts",
      "--reporter=default",
      "test/a.test.ts",
      "test/b.test.ts",
    ]);
    expect(build("change", ["uses", "the", "model"])[0].args).toEqual([
      "run",
      "--config",
      "config/vitest.config.ts",
      "--reporter=default",
      "-t",
      "uses the model",
    ]);
  });
});
