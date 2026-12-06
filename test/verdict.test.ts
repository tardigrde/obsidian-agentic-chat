import { describe, expect, it } from "vitest";
import { parseVerdict } from "../scripts/check-review-gate.mjs";
import { parseFinder, renderVerdict, validateReview } from "../scripts/verdict.mjs";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const proven = { command: "npx vitest run test/a.test.ts", output: "Tests 1 failed (1)" };
const finderPass = "OpenCode job: pass\n- src/a.ts:3 **Medium — a bug**\n- src/b.ts:9 **Medium — another**";

function review(findings: object[], extra: object = {}) {
  return { behaviorChange: "none", witness: "PASS (1 failed reverted)", findings, ...extra };
}

describe("verdict", () => {
  it("reads the finder state and its findings", () => {
    expect(parseFinder(finderPass)).toEqual({ state: "pass", count: 2, locations: ["src/a.ts:3", "src/b.ts:9"] });
    expect(parseFinder("OpenCode job: pass\nNo findings: the job passed and posted none.")).toEqual({ state: "pass", count: 0, locations: [] });
    expect(parseFinder("OpenCode job: pending\nThe job was still running")).toEqual({ state: "pending", count: 0, locations: [] });
    expect(parseFinder("garbage")).toEqual({ state: "unknown", count: 0, locations: [] });
  });

  it("reports a null finding as invalid instead of throwing", () => {
    expect(validateReview(review([null as unknown as object]), { state: "pass", count: 0 }).join("\n")).toMatch(/\?:\?: status must be/);
  });

  it("refuses a finding without the command and output that prove it", () => {
    const errors = validateReview(review([{ source: "own", file: "src/a.ts", line: 3, claim: "x", status: "confirmed", blocks: true, command: "", output: "" }]), { state: "pass", count: 0 });
    expect(errors.join("\n")).toMatch(/src\/a\.ts:3.*command you ran and its output/);
  });

  it("refuses a review that leaves a finder finding unanswered", () => {
    const answered = [{ source: "finder", file: "src/a.ts", line: 3, claim: "a bug", status: "rejected", ...proven }];
    expect(validateReview(review(answered), parseFinder(finderPass)).join("\n")).toMatch(/1 of 2 finder findings/);
  });

  it("matches finder answers by location, so a duplicate cannot stand in for a skipped one", () => {
    const twice = [
      { source: "finder", file: "src/a.ts", line: 3, claim: "a bug", status: "rejected", ...proven },
      { source: "finder", file: "src/a.ts", line: 3, claim: "a bug again", status: "rejected", ...proven },
    ];
    expect(validateReview(review(twice), parseFinder(finderPass)).join("\n")).toMatch(/not answered: src\/b\.ts:9/);
    const both = [twice[0], { ...twice[0], file: "src/b.ts", line: 9 }];
    expect(validateReview(review(both), parseFinder(finderPass))).toEqual([]);
  });

  it("needs one answer per finder finding, also two at the same line or one without a line", () => {
    const finder = parseFinder("OpenCode job: pass\n- src/a.ts:3 **one**\n- src/a.ts:3 **two**\n- **no location given**");
    const answer = { source: "finder", file: "src/a.ts", line: 3, claim: "a bug", status: "rejected", ...proven };
    expect(validateReview(review([answer]), finder).join("\n")).toMatch(/1 of 3 finder findings answered/);
    expect(validateReview(review([answer, answer]), finder).join("\n")).toMatch(/2 of 3 finder findings answered/);
    const other = { ...answer, file: "src/c.ts", line: 1 };
    expect(validateReview(review([answer, answer, other]), finder)).toEqual([]);
  });

  it("refuses a confirmed finding whose blocks is not true or false", () => {
    const finding = { source: "own", file: "src/a.ts", line: 3, claim: "x", status: "confirmed", blocks: "true", ...proven };
    expect(validateReview(review([finding]), { state: "pass", count: 0, locations: [] }).join("\n")).toMatch(/src\/a\.ts:3: blocks must be true or false/);
  });

  it("refuses a malformed review", () => {
    expect(validateReview(null, { state: "pass", count: 0 })).not.toEqual([]);
    expect(validateReview(review([{ file: "a", status: "maybe" }]), { state: "pass", count: 0 }).join("\n")).toMatch(/status/);
    expect(validateReview(review([], { behaviorChange: "" }), { state: "pass", count: 0 }).join("\n")).toMatch(/behaviorChange/);
  });

  it("a repo with no finder passes on the verifier's own findings", () => {
    expect(parseFinder("OpenCode job: none\n")).toEqual({ state: "none", count: 0, locations: [] });
    const text = renderVerdict({ head: HEAD, reviewer: "agent-review x", finder: { state: "none", count: 0 }, review: review([]) });
    expect(text).toMatch(/^Verdict: PASS\n/);
    expect(text).toContain("Finder: none");
  });

  it("computes the verdict from proven findings, not from the model's word", () => {
    const base = { head: HEAD, reviewer: "opencode deepseek-v4.1-flash", finder: { state: "pass", count: 0 } };
    expect(renderVerdict({ ...base, review: review([]) })).toMatch(/^Verdict: PASS\n/);
    const note = { source: "own", file: "src/a.ts", line: 3, claim: "a note", status: "confirmed", blocks: false, ...proven };
    expect(renderVerdict({ ...base, review: review([note]) })).toMatch(/^Verdict: PASS\+NOTES\n/);
    expect(renderVerdict({ ...base, review: review([{ ...note, blocks: true }]) })).toMatch(/^Verdict: FAIL\n/);
    const rejected = { ...note, status: "rejected", blocks: true };
    expect(renderVerdict({ ...base, review: review([rejected]) })).toMatch(/^Verdict: PASS\n/);
  });

  it("fails when the finder did not run at this head: that is not 'no findings'", () => {
    for (const state of ["pending", "failed", "missing", "unknown"]) {
      const text = renderVerdict({ head: HEAD, reviewer: "r", finder: { state, count: 0 }, review: review([]) });
      expect(text, state).toMatch(/^Verdict: FAIL\n/);
      expect(text, state).toContain(`Finder: ${state}`);
    }
  });

  it("writes a comment the review gate accepts, short and with the proof", () => {
    const note = { source: "finder", file: "src/a.ts", line: 3, claim: "a bug", status: "confirmed", blocks: false, ...proven };
    const text = renderVerdict({ head: HEAD, reviewer: "opencode deepseek-v4.1-flash", finder: { state: "pass", count: 1 }, review: review([note]) });
    expect(parseVerdict(text)).toMatchObject({ verdict: "PASS+NOTES", head: HEAD, citesCi: true });
    expect(text).toContain("src/a.ts:3");
    expect(text).toContain("npx vitest run test/a.test.ts");
    expect(text).toContain("Tests 1 failed (1)");
    expect(text.split("\n").length).toBeLessThan(20);
  });

  it("writes the Patch line, and the gate reads it", () => {
    const patch = "c".repeat(40);
    const text = renderVerdict({ head: HEAD, patch, reviewer: "r", finder: parseFinder(finderPass), review: review([]) });
    expect(text).toContain(`\nPatch: ${patch}\n`);
    expect(parseVerdict(text)).toMatchObject({ patch });
    expect(renderVerdict({ head: HEAD, reviewer: "r", finder: { state: "pass", count: 0, locations: [] }, review: review([]) })).not.toContain("Patch:");
  });

  it("a skipped finder (fork, draft, bot) does not make the verdict FAIL", () => {
    const finder = parseFinder("OpenCode job: skipped\nThe job was skipped (draft, fork, or bot PR)");
    expect(validateReview(review([]), finder)).toEqual([]);
    const text = renderVerdict({ head: HEAD, reviewer: "r", finder, review: review([]) });
    expect(text).toMatch(/^Verdict: PASS\n/);
    expect(text).toContain("Finder: skipped");
    const blocked = { source: "own", file: "src/a.ts", line: 3, claim: "bug", status: "confirmed", blocks: true, ...proven };
    expect(renderVerdict({ head: HEAD, reviewer: "r", finder, review: review([blocked]) })).toMatch(/^Verdict: FAIL\n/);
  });
});
