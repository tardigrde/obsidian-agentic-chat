import { describe, expect, it } from "vitest";
import { checkSelfTestVault, parseSelfTestReport, sessionCost } from "../support/self-test-oracle";

describe("self-test oracle: the vault diff is limited to the scratch folder", () => {
  const base = { "Welcome.md": "hi", "Notes/A.md": "a" };

  it("passes when the run made and removed only _self-test files", () => {
    expect(checkSelfTestVault(base, { ...base })).toEqual([]);
  });

  it("fails when a note outside _self-test changed, was created, or was removed", () => {
    expect(checkSelfTestVault(base, { ...base, "Welcome.md": "changed" })).toEqual(["changed outside _self-test/: Welcome.md"]);
    expect(checkSelfTestVault(base, { ...base, "Extra.md": "x" })).toEqual(["created outside _self-test/: Extra.md"]);
    expect(checkSelfTestVault(base, { "Welcome.md": "hi" })).toEqual(["removed outside _self-test/: Notes/A.md"]);
  });

  it("fails when the clean-up step left a _self-test file behind", () => {
    expect(checkSelfTestVault(base, { ...base, "_self-test/alpha.md": "# Alpha" })).toEqual(["clean-up left a file: _self-test/alpha.md"]);
  });

  it("does not treat a folder with a similar name as the scratch folder", () => {
    expect(checkSelfTestVault(base, { ...base, "_self-test-copy/a.md": "x" })).toEqual(["created outside _self-test/: _self-test-copy/a.md"]);
  });
});

describe("self-test oracle: the report", () => {
  const report = [
    "| # | Check | Result | Evidence |",
    "|---|---|---|---|",
    "| 1 | write alpha and beta | PASS | created |",
    "| 2 | read alpha | PASS | three lines |",
    "| 8 | rename beta | FAIL | link still points to beta |",
    "| 9 | skipped check | SKIP | no tool |",
  ].join("\n");

  it("counts PASS, FAIL, and SKIP rows and names the failing checks", () => {
    expect(parseSelfTestReport(report)).toEqual({ pass: 2, fail: 1, skip: 1, failed: ["8"] });
  });

  it("finds no rows when the model wrote no table, so the run cannot pass", () => {
    expect(parseSelfTestReport("All good, trust me.")).toEqual({ pass: 0, fail: 0, skip: 0, failed: [] });
  });
});

describe("self-test oracle: the cost", () => {
  it("sums the cost of every assistant message and ignores the rest", () => {
    const entries = [
      { type: "message", message: { role: "user" } },
      { type: "message", message: { role: "assistant", usage: { cost: { total: 0.012 } } } },
      { type: "message", message: { role: "assistant", usage: { cost: { total: 0.003 } } } },
      { type: "message", message: { role: "assistant" } },
    ];
    expect(sessionCost(entries)).toBeCloseTo(0.015, 6);
  });
});
