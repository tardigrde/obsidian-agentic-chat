import { describe, expect, it } from "vitest";
import { blankComments, isFunctionalComment, scanComments } from "../../scripts/lib/comments.mjs";

const file = (text: string) => scanComments(text, "src/example.ts");

describe("comment scanner", () => {
  it("finds line and block comments but not markers inside strings, templates, or regexes", () => {
    const text = [
      'const url = "https://example.com//not-a-comment";',
      "const template = `// not a comment ${1 + 1}`;",
      "const pattern = /\\/\\/ not a comment/;",
      "// real line",
      "/* real block */",
      "const x = 1; // trailing line",
    ].join("\n");
    expect(file(text).map((comment) => comment.raw)).toEqual([
      "// real line",
      "/* real block */",
      "// trailing line",
    ]);
    expect(file(text).map((comment) => comment.line)).toEqual([4, 5, 6]);
  });

  it("keeps functional directives out of the count", () => {
    for (const raw of [
      '/// <reference types="node" />',
      "// @ts-expect-error deliberate",
      "// eslint-disable-next-line no-console",
      "const x = 1; // NOSONAR",
      "/* istanbul ignore next */",
      "// Stryker disable next-line all",
      "// Adapted from pi-obsidian (Simon Liang), MIT License.",
    ]) {
      expect(isFunctionalComment(raw)).toBe(true);
    }
    expect(isFunctionalComment("// explain the ordering")).toBe(false);
  });

  it("blanks comments but keeps code, strings, and line numbers", () => {
    const text = ['const a = "Buffer"; // Buffer note', "/* Buffer", "   block */", "const b = Buffer.from(a);"].join("\n");
    const blanked = blankComments(text, "src/example.ts");
    expect(blanked.split("\n")).toHaveLength(4);
    expect(blanked).toHaveLength(text.length);
    expect(blanked).toContain('"Buffer"');
    expect(blanked).toContain("Buffer.from");
    expect(blanked.match(/\bBuffer\b/g)).toHaveLength(2);
  });
});
