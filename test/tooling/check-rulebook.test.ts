import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * BRAIN-44 P5: one rulebook. The ship path (what an agent reads before a
 * one-change PR) stays under about 4k tokens, and the rules live in one list.
 */

const SHIP_PATH = ["AGENTS.md", ".agents/skills/ship-change/SKILL.md", "docs/development/testing.md"];
/** About 4k tokens at 4 characters per token. */
const SHIP_PATH_BUDGET = 16_000;

const read = (file: string) => readFileSync(file, "utf8");

describe("rulebook", () => {
  it("keeps the ship path under its budget", () => {
    const size = SHIP_PATH.reduce((sum, file) => sum + read(file).length, 0);
    expect(size, `ship path is ${size} characters`).toBeLessThanOrEqual(SHIP_PATH_BUDGET);
  });

  it("has one numbered rules list in AGENTS.md", () => {
    const rules = read("AGENTS.md").split("## Rules")[1]?.split("\n## ")[0] ?? "";
    const numbers = [...rules.matchAll(/^(\d+)\. \*\*/gm)].map((match) => Number(match[1]));
    expect(numbers.length).toBeGreaterThan(5);
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
  });

  it("states the merge rule only in AGENTS.md", () => {
    const others = [
      ".agents/skills/ship-change/SKILL.md",
      ".agents/skills/verify-pr/SKILL.md",
      "docs/development/testing.md",
      "docs/development/trust.md",
    ];
    for (const file of others) expect(read(file), file).not.toMatch(/merge only (on|after|when) the owner/i);
  });

  it("states the review round limit and who starts the CI reviewer only in AGENTS.md", () => {
    const others = [
      "CONTRIBUTING.md",
      ".github/pull_request_template.md",
      ".agents/skills/ship-change/SKILL.md",
      ".agents/skills/verify-pr/SKILL.md",
      "docs/development/cloud-agent.md",
      "docs/development/testing.md",
      "docs/development/trust.md",
    ];
    for (const file of others) {
      expect(read(file), file).not.toMatch(/\b(two|three|\d)\s+(failed|review|CI)\s+rounds?\b/i);
      expect(read(file), file).not.toMatch(/only the owner starts the CI\s+reviewer/i);
    }
  });
});
