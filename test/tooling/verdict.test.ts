import { describe, expect, it } from "vitest";
import { parseVerdict } from "../../scripts/check-review-gate.mjs";
import { renderVerdict, validateReview } from "../../scripts/verdict.mjs";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const proven = { command: "npx vitest run test/a.test.ts", output: "Tests 1 failed (1)" };

function review(findings: object[], extra: object = {}) {
  return { behaviorChange: "none", witness: "PASS (1 failed reverted)", findings, ...extra };
}

describe("verdict", () => {
  it("reports a null finding as invalid instead of throwing", () => {
    expect(validateReview(review([null as unknown as object])).join("\n")).toMatch(/\?:\?: status must be/);
  });

  it("refuses a finding without the command and output that prove it", () => {
    const errors = validateReview(review([{ source: "own", file: "src/a.ts", line: 3, claim: "x", status: "confirmed", blocks: true, command: "", output: "" }]));
    expect(errors.join("\n")).toMatch(/src\/a\.ts:3.*command you ran and its output/);
  });

  it("refuses a confirmed finding whose blocks is not true or false", () => {
    const finding = { source: "own", file: "src/a.ts", line: 3, claim: "x", status: "confirmed", blocks: "true", ...proven };
    expect(validateReview(review([finding])).join("\n")).toMatch(/src\/a\.ts:3: blocks must be true or false/);
  });

  it("refuses a malformed review", () => {
    expect(validateReview(null)).not.toEqual([]);
    expect(validateReview(review([{ file: "a", status: "maybe" }])).join("\n")).toMatch(/status/);
    expect(validateReview(review([], { behaviorChange: "" })).join("\n")).toMatch(/behaviorChange/);
  });

  it("computes the verdict from proven findings, not from the model's word", () => {
    const base = { head: HEAD, reviewer: "opencode deepseek-v4.1-flash" };
    expect(renderVerdict({ ...base, review: review([]) })).toMatch(/^Verdict: PASS\n/);
    const note = { source: "own", file: "src/a.ts", line: 3, claim: "a note", status: "confirmed", blocks: false, ...proven };
    expect(renderVerdict({ ...base, review: review([note]) })).toMatch(/^Verdict: PASS\+NOTES\n/);
    expect(renderVerdict({ ...base, review: review([{ ...note, blocks: true }]) })).toMatch(/^Verdict: FAIL\n/);
    const rejected = { ...note, status: "rejected", blocks: true };
    expect(renderVerdict({ ...base, review: review([rejected]) })).toMatch(/^Verdict: PASS\n/);
  });

  it("writes a comment the review gate accepts, short and with the proof", () => {
    const note = { source: "finder", file: "src/a.ts", line: 3, claim: "a bug", status: "confirmed", blocks: false, ...proven };
    const text = renderVerdict({ head: HEAD, reviewer: "opencode deepseek-v4.1-flash", review: review([note]) });
    expect(parseVerdict(text)).toMatchObject({ verdict: "PASS+NOTES", head: HEAD, citesCi: true });
    expect(text).toContain("src/a.ts:3");
    expect(text).toContain("npx vitest run test/a.test.ts");
    expect(text).toContain("Tests 1 failed (1)");
    expect(text.split("\n").length).toBeLessThan(20);
  });

  it("writes the Patch line, and the gate reads it", () => {
    const patch = "c".repeat(40);
    const text = renderVerdict({ head: HEAD, patch, reviewer: "r", review: review([]) });
    expect(text).toContain(`\nPatch: ${patch}\n`);
    expect(parseVerdict(text)).toMatchObject({ patch });
    expect(renderVerdict({ head: HEAD, reviewer: "r", review: review([]) })).not.toContain("Patch:");
  });
});
