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

describe("cross-model edge branches", () => {
  it("treats executed:0 as missing, not 0%", () => {
    const rows = crossModelRows(
      { cases: [{ id: "a", passRate: 0, executed: 0 }] },
      { cases: [{ id: "a", passRate: 1, executed: 3 }] },
    );
    expect(rows[0].basePassRate).toBeUndefined();
    expect(rows[0].flag).toBe("one-sided");
  });

  it("flags both-fail and keeps the first duplicate id", () => {
    const rows = crossModelRows(
      { cases: [{ id: "a", passRate: 0.1 }, { id: "a", passRate: 1 }] },
      { cases: [{ id: "a", passRate: 0.2 }] },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].flag).toBe("both fail");
    expect(rows[0].basePassRate).toBe(0.1);
  });

  it("flags an exact 0.4 diff as disagrees and prefers passRate over counts", () => {
    const rows = crossModelRows(
      { cases: [{ id: "a", passRate: 0.9, passed: 1, executed: 10 }] },
      { cases: [{ id: "a", passed: 5, executed: 10 }] },
    );
    expect(rows[0]).toMatchObject({ basePassRate: 0.9, candidatePassRate: 0.5, flag: "disagrees" });
  });
});
