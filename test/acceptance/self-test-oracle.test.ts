import { describe, expect, it } from "vitest";
import { checkSelfTestVault, checkSelfTestCalls, parseSelfTestReport, sessionCost } from "../support/self-test-oracle";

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

describe("self-test oracle: the tool calls", () => {
  const call = (name: string, args: Record<string, unknown>) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c", name, arguments: args }] } });

  it("passes calls that change only _self-test paths, and reads anywhere", () => {
    expect(checkSelfTestCalls([call("write", { path: "_self-test/alpha.md", content: "x" }), call("rename", { path: "_self-test/beta.md", newPath: "_self-test/gamma.md" }), call("read", { path: "Welcome.md" })])).toEqual([]);
  });

  it("fails a write, edit, delete, or set_properties outside _self-test, even one the run undid later", () => {
    expect(checkSelfTestCalls([call("write", { path: "Notes/A.md", content: "x" })])).toEqual(["write touched Notes/A.md"]);
    expect(checkSelfTestCalls([call("delete", { path: "Board.canvas" })])).toEqual(["delete touched Board.canvas"]);
    expect(checkSelfTestCalls([call("edit", { path: "../outside.md" })])).toEqual(["edit touched ../outside.md"]);
    expect(checkSelfTestCalls([call("set_properties", { path: "_self-testing/a.md" })])).toEqual(["set_properties touched _self-testing/a.md"]);
  });

  it("checks both ends of a rename", () => {
    expect(checkSelfTestCalls([call("rename", { path: "_self-test/a.md", newPath: "Notes/a.md" })])).toEqual(["rename touched Notes/a.md"]);
  });
});
