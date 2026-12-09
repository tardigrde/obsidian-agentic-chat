import { describe, expect, it } from "vitest";
import { crossModelRows, formatCrossModel } from "../../../scripts/eval/cross-model";

const base = {
  cases: [
    { id: "a.saturated", passRate: 1 },
    { id: "b.drops", passRate: 1 },
    { id: "c.only-base", passRate: 0.5 },
  ],
};
const candidate = {
  cases: [
    { id: "a.saturated", passRate: 1 },
    { id: "b.drops", passed: 1, executed: 10 },
  ],
};

describe("cross-model rows", () => {
  it("flags saturation, disagreement, and one-sided cases", () => {
    const rows = crossModelRows(base, candidate);
    expect(rows.find((row) => row.id === "a.saturated")?.flag).toBe("both saturated");
    expect(rows.find((row) => row.id === "b.drops")).toMatchObject({ diff: -0.9, flag: "disagrees" });
    expect(rows.find((row) => row.id === "c.only-base")?.flag).toBe("one-sided");
  });

  it("formats a markdown table with a summary line", () => {
    const text = formatCrossModel(base, candidate);
    expect(text).toContain("| b.drops | 100% | 10% | -90 pp | disagrees |");
    expect(text).toContain("Disagreements: 1");
  });
});
