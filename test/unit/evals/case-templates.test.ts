import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildHeldoutSuite, chainSearchCase, HELDOUT_SEED_BASE, ownersListCase } from "../../../scripts/eval/case-templates";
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

describe("template ground truth across seeds", () => {
  it("chain answer equals the final reschedule date for many seeds", () => {
    for (const seed of [1, 7, 42, 99, 20261209]) {
      const evalCase = chainSearchCase(seed) as {
        turns: Array<{ checks: Array<{ text?: string }> }>;
        seed: { files: Record<string, string> };
      };
      const reschedule2 = Object.entries(evalCase.seed.files).find(([path]) => path.includes("reschedule 2"))?.[1] ?? "";
      const finalDate = /moved to (\d{4}-\d{2}-\d{2})/.exec(reschedule2)?.[1];
      expect(finalDate, `seed ${seed}`).toBeDefined();
      expect(evalCase.turns[0].checks[0].text).toBe(finalDate);
      const original = Object.entries(evalCase.seed.files).find(([, text]) => /Appointment: \d{4}-\d{2}-\d{2}/.test(text))?.[1] ?? "";
      const originalDate = /Appointment: (\d{4}-\d{2}-\d{2})/.exec(original)?.[1];
      expect(originalDate).not.toBe(finalDate);
    }
  });

  it("chain ids are distinct per subject", () => {
    const ids = new Set(Array.from({ length: 40 }, (_, seed) => (chainSearchCase(seed) as { id: string }).id));
    expect(ids.size).toBeGreaterThan(1);
  });

  it("appointment time check rejects a wrong hour", () => {
    const evalCase = chainSearchCase(20261209) as {
      turns: Array<{ checks: Array<{ text?: string; regex?: boolean; flags?: string }> }>;
      seed: { files: Record<string, string> };
    };
    const reschedule2 = Object.values(evalCase.seed.files).find((text) => text.includes("reschedule 2")) ?? "";
    const finalTime = /moved to \d{4}-\d{2}-\d{2} at (\d{1,2}:\d{2})/.exec(reschedule2)?.[1] ?? "";
    const [hourText, minuteText] = finalTime.split(":");
    const wrongHour = String((Number(hourText) + 2) % 24).padStart(2, "0");
    const wrongAnswer = `${hourText}:${minuteText} and also ${wrongHour}:${minuteText}`;
    const pattern = new RegExp(evalCase.turns[1].checks[0].text ?? "", evalCase.turns[1].checks[0].flags ?? "");
    // The correct time matches; a sentence holding only the wrong hour does not rescue the day part.
    expect(pattern.test(`at ${finalTime}`)).toBe(true);
    expect(pattern.test(`at ${wrongHour}:${minuteText}sharp`)).toBe(false);
    void wrongAnswer;
  });

  it("owners index, seed frontmatter, and checks agree", () => {
    const evalCase = ownersListCase(5) as {
      seed: { files: Record<string, string> };
      checks: Array<{ type: string; path: string; key?: string; value?: string }>;
    };
    const index = evalCase.seed.files["400 Projects/Owners index.md"] ?? "";
    const rows = [...index.matchAll(/\| ([A-Za-z]+) \| ([^|]+) \|/g)]
      .map((m) => ({ project: m[1] as string, owner: (m[2] ?? "").trim() }))
      .filter((row) => row.project !== "Project");
    expect(rows.length).toBeGreaterThanOrEqual(10);
    for (const row of rows) {
      const path = `400 Projects/${row.project} - Plan.md`;
      const seedText = evalCase.seed.files[path] ?? "";
      const seedOwner = /owner: ([^\n]+)/.exec(seedText)?.[1];
      const check = evalCase.checks.find((c) => c.path === path && (c.type === "frontmatter_equals" || c.type === "unchanged"));
      if (row.owner === "TBD" || row.owner === "unassigned") {
        expect(seedOwner, row.project).toBeUndefined();
        expect(check?.type).toBe("unchanged");
      } else {
        expect(check?.type).toBe("frontmatter_equals");
        expect(check?.value).toBe(row.owner);
        if (seedOwner !== undefined) expect(seedOwner).toBe(row.owner);
      }
    }
  });

  it("pins the committed held-out suite to the generator", () => {
    const committed = JSON.parse(readFileSync("test/evals/tool-use/heldout.eval.json", "utf8")) as unknown;
    expect(committed).toEqual(buildHeldoutSuite(HELDOUT_SEED_BASE));
  });
});
