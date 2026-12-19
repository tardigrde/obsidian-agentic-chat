import { describe, expect, it } from "vitest";
import { grepContent } from "../../../src/vault/search";

describe("A08-M18 nested-quantifier regex search", () => {
  it("returns promptly instead of freezing on a long adversarial line", () => {
    const line = `${"a".repeat(25)}b`;
    const start = Date.now();
    expect(() => grepContent("note.md", line, "(a+)+$", { regex: true })).not.toThrow();
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
