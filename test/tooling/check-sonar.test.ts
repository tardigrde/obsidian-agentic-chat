import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bareDisables, findingsOnChangedLines, parseAddedLines } from "../../scripts/check-sonar.mjs";

describe("local sonar gate", () => {
  it("reads added line numbers from a unified diff", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -9,0 +10,2 @@",
      "+const a = 1;",
      "+const b = 2;",
      "@@ -12 +15,2 @@",
      "-const old = 1;",
      "+++ added content starting with two pluses",
      "+const next = 2;",
    ].join("\n");
    const changed = parseAddedLines(diff);
    expect([...changed.keys()]).toEqual(["src/a.ts"]);
    expect([...changed.get("src/a.ts") ?? []].sort((left, right) => left - right)).toEqual([10, 11, 15, 16]);
  });

  it("fails on a finding on a changed line and passes the same finding on an unchanged line", () => {
    const changed = new Map([["src/a.ts", new Set([10])]]);
    const result = (line: number) => [
      { filePath: "/repo/src/a.ts", messages: [{ line, ruleId: "sonarjs/no-nested-conditional", message: "nested ternary" }] },
    ];
    expect(findingsOnChangedLines(result(10), changed, "/repo")).toEqual([
      { file: "src/a.ts", line: 10, ruleId: "sonarjs/no-nested-conditional", message: "nested ternary" },
    ]);
    expect(findingsOnChangedLines(result(9), changed, "/repo")).toEqual([]);
  });

  it("rejects a bare rule disable on a changed line and accepts a reasoned one", () => {
    const changed = new Set([2, 3, 4, 5, 6]);
    const text = [
      "const a = 1;",
      "// eslint-disable-next-line sonarjs/no-nested-conditional",
      "// eslint-disable-next-line sonarjs/no-nested-conditional -- the nested branch reads clearer here",
      'const fake = "// eslint-disable-next-line sonarjs/no-nested-conditional";',
      "/* eslint-disable no-console */",
      "const b = 2; // NOSONAR",
    ].join("\n");
    expect(bareDisables(text, "src/a.ts", changed).map((item) => [item.line, item.directive])).toEqual([
      [2, "eslint-disable-next-line"],
      [5, "eslint-disable"],
      [6, "NOSONAR"],
    ]);
    // An unchanged bare disable is old debt; the new-code gate does not fail it.
    expect(bareDisables(text, "src/a.ts", new Set([2]))).toHaveLength(1);
    expect(bareDisables("// eslint-disable-next-line sonarjs/void-use -- fixture", "src/a.ts", new Set([1]))).toEqual([]);
  });

  it("keeps the two false-positive rules off and runs the step in check", () => {
    const config = readFileSync("config/eslint.sonar.mjs", "utf8");
    expect(config).toContain('"sonarjs/null-dereference": "off"');
    expect(config).toContain('"sonarjs/function-return-type": "off"');
    const lanes = readFileSync("scripts/verify-lanes.mjs", "utf8");
    expect(lanes).toContain("scripts/check-sonar.mjs");
  });
});
