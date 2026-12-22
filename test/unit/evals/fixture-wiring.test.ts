import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolUseCase } from "../../../scripts/eval/tool-use-core";
import { expandFixturePlaceholders, needsFixture, type ToolUsePlan } from "../../../scripts/eval/tool-use-plan";
import { withShardMcpFixture } from "../../../scripts/run-tool-use-evals";

const CORE_SUITE_PATH = path.join(process.cwd(), "test/evals/tool-use/core.eval.json");
const FIXTURE_MARKER = ", fixture server";
const MCP_FIXTURE_MARKER = ", fake MCP server";

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

/** Run the existing dry-run path: no key, no network, no output files. */
function runDryRun(suitePath: string) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/run-tool-use-evals.ts", "--suite", suitePath, "--dry-run"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, AGENTIC_CHAT_API_KEY: "", AGENTIC_CHAT_THINKING_LEVEL: "" },
    },
  );
}

/** A one-case suite that reuses the core suite's model, budget, and turn limits. */
async function writeSuite(evalCase: Record<string, unknown>): Promise<string> {
  const base = JSON.parse(readFileSync(CORE_SUITE_PATH, "utf8")) as Record<string, unknown>;
  const root = await mkdtemp(path.join(tmpdir(), "fixture-wiring-"));
  tempRoots.push(root);
  const suitePath = path.join(root, "fixture-wiring.eval.json");
  const suite = { ...base, name: "fixture-wiring", runsPerCase: 1, smoke: undefined, canary: undefined, cases: [evalCase] };
  await writeFile(suitePath, `${JSON.stringify(suite, null, 2)}\n`, "utf8");
  return suitePath;
}

function webCase(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "web.easy.article",
    turns: [{ say: "Read {{fixture}}/article and report the published date.", checks: [] }],
    seed: { files: {} },
    checks: [{ type: "answer_contains", text: "2026-01-05" }],
    ...overrides,
  };
}

function makeCase(overrides: Partial<ToolUseCase> = {}): ToolUseCase {
  return {
    id: "web.easy.article",
    turns: [{ say: "Read {{fixture}}/article and report the published date.", checks: [] }],
    seed: { files: {}, binaryFiles: {} },
    checks: [],
    ...overrides,
  };
}

describe("fixture helpers", () => {
  it("replaces every placeholder with the base URL", () => {
    const [expanded] = expandFixturePlaceholders(
      [makeCase({ turns: [{ say: "Compare {{fixture}}/article with {{fixture}}/article-v2.", checks: [] }] })],
      "http://localhost:4321",
    );

    expect(expanded.turns[0].say).toBe("Compare http://localhost:4321/article with http://localhost:4321/article-v2.");
  });

  it("returns a case without a placeholder unchanged", () => {
    const original = makeCase({ turns: [{ say: "Answer from the vault only.", checks: [] }] });

    const [expanded] = expandFixturePlaceholders([original], "http://localhost:4321");

    expect(expanded).toBe(original);
  });

  it("refuses a placeholder prompt when no base URL is available", () => {
    const evalCase = makeCase({ id: "web.hard.missing", turns: [{ say: "Fetch {{fixture}}/article.", checks: [] }] });

    expect(() => expandFixturePlaceholders([evalCase], undefined)).toThrow(
      /Case web\.hard\.missing uses \{\{fixture\}\} in its prompt, but no fixture server base URL is available\./,
    );
  });

  it("detects a placeholder prompt and an opted-in web setting", () => {
    expect(needsFixture([makeCase()])).toBe(true);
    expect(needsFixture([makeCase({ turns: [{ say: "plain", checks: [] }], settings: { "web.enabled": true } })])).toBe(true);
    expect(needsFixture([makeCase({ turns: [{ say: "plain", checks: [] }], settings: { "web.enabled": false } })])).toBe(false);
    expect(needsFixture([makeCase({ turns: [{ say: "plain", checks: [] }], settings: { ignoredGlobs: "" } })])).toBe(false);
    expect(needsFixture([])).toBe(false);
  });
});

describe("fixture wiring in the tool-use runner", () => {
  it("marks a case with a {{fixture}} prompt as needing the fixture server", async () => {
    const suitePath = await writeSuite(webCase());

    const result = runDryRun(suitePath);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`- web.easy.article: 1 run(s), 0 seed file(s)${FIXTURE_MARKER}`);
  });

  it("marks a case that enables web access as needing the fixture server", async () => {
    const suitePath = await writeSuite(
      webCase({ turns: [{ say: "Fetch the article I saved and report its published date.", checks: [] }], settings: { "web.enabled": true } }),
    );

    const result = runDryRun(suitePath);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`- web.easy.article: 1 run(s), 0 seed file(s)${FIXTURE_MARKER}`);
  });

  it("marks a case that enables MCP as needing the fake MCP server", async () => {
    const suitePath = await writeSuite({
      id: "tools.easy.mcp",
      turns: [{ say: "Find the ticket tool and read ticket T-42.", checks: [] }],
      seed: { files: {} },
      settings: { "mcp.enabled": true },
      checks: [{ type: "answer_contains", text: "T-42" }],
    });

    const result = runDryRun(suitePath);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`- tools.easy.mcp: 1 run(s), 0 seed file(s)${MCP_FIXTURE_MARKER}`);
  });

  it("marks tools.medium.mcp for the fake MCP server in core, and tools.medium.web for the web fixture in regression", () => {
    const core = runDryRun(CORE_SUITE_PATH);
    expect(core.status, core.stderr).toBe(0);
    const coreLines = core.stdout.split("\n").filter((line) => line.startsWith("- "));
    expect(coreLines).toHaveLength(12);
    const mcpLine = coreLines.find((line) => line.startsWith("- tools.medium.mcp: "));
    expect(mcpLine, "tools.medium.mcp must be in the core dry run").toBeDefined();
    expect(coreLines.filter((line) => line.includes(MCP_FIXTURE_MARKER))).toEqual([mcpLine]);
    expect(coreLines.filter((line) => line.includes(FIXTURE_MARKER))).toEqual([]);

    const regression = runDryRun(CORE_SUITE_PATH.replace("core.eval.json", "regression.eval.json"));
    expect(regression.status, regression.stderr).toBe(0);
    const regressionLines = regression.stdout.split("\n").filter((line) => line.startsWith("- "));
    const webLine = regressionLines.find((line) => line.startsWith("- tools.medium.web: "));
    expect(webLine, "tools.medium.web must be in the regression dry run").toBeDefined();
    expect(regressionLines.filter((line) => line.includes(FIXTURE_MARKER))).toEqual([webLine]);
  });

});

describe("per-shard MCP fixture", () => {
  const planWithMcp = { cases: [{ settings: { "mcp.enabled": true }, seed: { files: {}, binaryFiles: {} } }] } as unknown as ToolUsePlan;

  it("passes a plan without MCP cases through unchanged", async () => {
    const plain = { cases: [] } as unknown as ToolUsePlan;
    await expect(withShardMcpFixture(plain, async (plan) => plan)).resolves.toBe(plain);
  });

  it("gives concurrent shards distinct fixture URLs", async () => {
    const urls: string[] = [];
    await Promise.all([
      withShardMcpFixture(planWithMcp, async (plan) => {
        urls.push(plan.mcpFixtureUrl ?? "");
      }),
      withShardMcpFixture(planWithMcp, async (plan) => {
        urls.push(plan.mcpFixtureUrl ?? "");
      }),
    ]);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBeTruthy();
    expect(new Set(urls).size).toBe(2);
  });

  it("gives a shard with an external folder its own filesystem server, and removes the folder after it", async () => {
    const planWithFiles = {
      cases: [{ settings: { "mcp.enabled": true }, seed: { files: {}, binaryFiles: {}, external: { "a.log": "x" } } }],
    } as unknown as ToolUsePlan;
    const seen = await withShardMcpFixture(planWithFiles, async (plan) => plan.filesMcp);
    expect(seen?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(existsSync(seen?.root ?? "")).toBe(false);
  }, 30_000);
});
