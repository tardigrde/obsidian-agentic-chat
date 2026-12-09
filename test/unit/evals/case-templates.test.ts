import { describe, expect, it } from "vitest";
import { buildHeldoutSuite, chainSearchCase, ownersListCase } from "../../../scripts/eval/case-templates";
import { validateToolUseSuite } from "../../../scripts/eval/tool-use-core";

describe("seeded case templates", () => {
  it("is deterministic: same seed, same case", () => {
    expect(chainSearchCase(42)).toEqual(chainSearchCase(42));
    expect(ownersListCase(7)).toEqual(ownersListCase(7));
  });

  it("varies with the seed", () => {
    expect(chainSearchCase(42)).not.toEqual(chainSearchCase(43));
    expect(ownersListCase(7)).not.toEqual(ownersListCase(8));
  });

  it("generates a suite that passes validation", () => {
    const suite = validateToolUseSuite(buildHeldoutSuite(20261209));
    expect(suite.name).toBe("heldout");
    expect(suite.cases).toHaveLength(2);
  });

  it("chain checks name the last reschedule date, and that date is in the seed", () => {
    const evalCase = chainSearchCase(99) as {
      turns: Array<{ checks: Array<{ text?: string }> }>;
      seed: { files: Record<string, string> };
    };
    const answer = evalCase.turns[0].checks[0].text as string;
    expect(Object.values(evalCase.seed.files).join("\n")).toContain(answer);
    const forbidden = evalCase.turns[0].checks.slice(1).map((check) => check.text);
    for (const date of forbidden) {
      expect(date).not.toBe(answer);
    }
  });

  it("owners checks match the generated assignments", () => {
    const evalCase = ownersListCase(5) as {
      seed: { files: Record<string, string> };
      checks: Array<{ type: string; path: string; value?: string }>;
    };
    const missing = evalCase.checks.filter((check) => check.type === "frontmatter_equals");
    expect(missing).toHaveLength(9);
    for (const check of missing) {
      expect(evalCase.seed.files[check.path]).toBeDefined();
      if (check.value) expect(check.value.length).toBeGreaterThan(0);
    }
    const skipped = evalCase.checks.filter((check) => check.type === "unchanged" && check.path.includes("Plan.md"));
    expect(skipped.length).toBeGreaterThanOrEqual(3);
  });
});
