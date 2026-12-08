import { describe, expect, it } from "vitest";
import { findingErrors, runCheck } from "../../scripts/check-findings.mjs";

const files: Record<string, string> = { "test/a.test.ts": 'describe("x", () => {\n  it("fixed it", () => {\n    expect(1).toBe(1);\n  });\n});\n' };
const read = (file: string) => files[file] ?? null;
const errors = (findings: Array<Record<string, unknown>>) => findingErrors("f.json", { findings }, read);

describe("findings regression compiler", () => {
  it("passes an S1 with a test that exists, an S2 with a waiver, and an S3 with neither", () => {
    expect(
      errors([
        { id: "A", severity: "S1", test: "test/a.test.ts#fixed it" },
        { id: "B", severity: "S2", waived: "tracked in NEXT.md and fixed in track A" },
        { id: "C", severity: "S3" },
      ]),
    ).toEqual([]);
  });

  it("fails an S1 or S2 finding that has no test and no waiver", () => {
    expect(errors([{ id: "A", severity: "S1" }])).toEqual(["f.json: A: S1 finding has no test and no waiver"]);
    expect(errors([{ id: "B", severity: "S2" }])).toEqual(["f.json: B: S2 finding has no test and no waiver"]);
  });

  it("fails a test ref that does not resolve, a short waiver, both at once, and a duplicate id", () => {
    expect(errors([{ id: "A", severity: "S1", test: "test/a.test.ts#renamed" }])).toEqual(['f.json: A: no test titled "renamed" in test/a.test.ts']);
    expect(errors([{ id: "A", severity: "S1", test: "test/missing.test.ts#x" }])).toEqual(["f.json: A: test file test/missing.test.ts is not under test/ or does not exist"]);
    expect(errors([{ id: "A", severity: "S2", waived: "later" }])).toEqual(["f.json: A: the waiver is too short to be a reason"]);
    expect(errors([{ id: "A", severity: "S2", test: "test/a.test.ts#fixed it", waived: "w".repeat(40) }])).toEqual(["f.json: A: has both a test and a waiver: keep one"]);
    expect(errors([{ id: "A", severity: "S3" }, { id: "A", severity: "S3" }])).toEqual(["f.json: A: duplicate id"]);
  });

  it("holds for the committed findings", () => {
    expect(runCheck()).toEqual([]);
  });
});
