import { describe, expect, it } from "vitest";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { compactDiffLines, diffLines } from "../../../src/vault/diff";
import { applyExactEditsPartial, type ExactEdit } from "../../../src/vault/edit";
import { normalizeVaultPath } from "../../../src/vault/path";
import { formatFrontmatterScalar, parseFrontmatterFields } from "../../../src/vault/frontmatter";
import {
  TOOL_OUTPUT_BEGIN_ESCAPED,
  TOOL_OUTPUT_END_ESCAPED,
  TOOL_OUTPUT_END_MARKER,
  unwrapToolOutput,
  wrapToolOutput,
} from "../../../src/tools/tool-output-wrapper";

/**
 * Tear trial, phase 2 (2026-12-11): property candidates from the slice
 * reports, scoped by the stress-test verdicts. Live-bug witnesses use
 * it.fails so the suite stays green and flips loud when fixed.
 */

const line = gen.constantFrom("a", "b", "");
const lines = gen.array(line, { minLength: 0, maxLength: 6 });
const textOf = gen.tuple(lines, lines).map(([before, after]) => ({
  before: before.join("\n"),
  after: after.join("\n"),
}));

propTest(
  "diff (tear trial): context+remove rebuilds before, context+add rebuilds after",
  property(textOf, ({ before, after }) => {
    // One trailing newline is a terminator, not a final empty line (diff.ts splitLines).
    const norm = (text: string) => (text.endsWith("\n") ? text.slice(0, -1) : text);
    const ops = diffLines(before, after);
    expect(ops.filter((op) => op.op !== "add").map((op) => op.text).join("\n")).toBe(norm(before));
    expect(ops.filter((op) => op.op !== "remove").map((op) => op.text).join("\n")).toBe(norm(after));
  }),
);

propTest(
  "diff (tear trial): compact window is a contiguous bounded slice",
  property(textOf, gen.int({ min: 0, max: 4 }), ({ before, after }, maxLines) => {
    const all = diffLines(before, after);
    const window = compactDiffLines(all, { maxLines });
    expect(window.hiddenBefore + window.lines.length + window.hiddenAfter).toBe(window.total);
    expect(window.lines).toEqual(all.slice(window.start, window.end));
    expect(window.lines.length).toBeLessThanOrEqual(Math.max(maxLines, 0) === 0 ? window.lines.length : maxLines);
  }),
);

const token = gen.constantFrom("a", "b", " ", "aa");
const joined = (minLength: number, maxLength: number) =>
  gen.array(token, { minLength, maxLength }).map((parts) => parts.join(""));

propTest(
  "exact-edit (tear trial): applied and failed partition the batch, spans never overlap",
  property(
    joined(1, 8),
    gen.array(gen.record({ oldText: joined(1, 4), newText: gen.constantFrom("x", "yy", "") }), {
      minLength: 1,
      maxLength: 4,
    }),
    (content, edits: ExactEdit[]) => {
      const result = applyExactEditsPartial(content, edits);
      expect(result.applied.length + result.failed.length).toBe(edits.length);
      let lastEnd = -1;
      let rebuilt = "";
      let cursor = 0;
      for (const applied of result.applied) {
        expect(applied.start).toBeGreaterThanOrEqual(lastEnd);
        expect(content.slice(applied.start, applied.end)).toBe(applied.oldText);
        rebuilt += content.slice(cursor, applied.start) + applied.newText;
        cursor = applied.end;
        lastEnd = applied.end;
      }
      rebuilt += content.slice(cursor);
      expect(result.content).toBe(rebuilt);
    },
  ),
);

const outputToken = gen.constantFrom(
  "a",
  " ",
  "\n",
  "[BEGIN_UNTRUSTED_TOOL_OUTPUT]",
  "[END_UNTRUSTED_TOOL_OUTPUT]",
  TOOL_OUTPUT_BEGIN_ESCAPED,
  TOOL_OUTPUT_END_ESCAPED,
  `${TOOL_OUTPUT_END_ESCAPED}_ORIG_`,
  "[BEGIN",
  "[END",
);

propTest(
  "tool-output (tear trial): unwrap(wrap(x)) returns x and exactly one real END marker closes the wrap",
  property(gen.array(outputToken, { minLength: 0, maxLength: 5 }).map((parts) => parts.join("")), (x) => {
    const wrapped = wrapToolOutput(x);
    expect(unwrapToolOutput(wrapped)).toBe(x);
    expect(wrapped.endsWith(TOOL_OUTPUT_END_MARKER)).toBe(true);
    expect(wrapped.split(TOOL_OUTPUT_END_MARKER)).toHaveLength(2);
  }),
);

const scalarToken = gen.constantFrom("a", " ", '"', "\\", ":", "#", "\n", "\r", "é", "---", "  padded  ");
propTest(
  "frontmatter scalar (tear trial): format then parse returns the documented normalisation",
  property(gen.array(scalarToken, { minLength: 0, maxLength: 5 }).map((parts) => parts.join("")), (value) => {
    const text = `---\ntitle: ${formatFrontmatterScalar(value)}\n---\nbody`;
    expect(parseFrontmatterFields(text)?.get("title")).toBe(value.replace(/\r?\n/g, " ").trim());
  }),
);

describe("path spelling (tear trial witnesses)", () => {
  // Live bug verified 2026-12-11: isPluginInternalPath compares case-sensitively
  // (src/vault/path.ts), while pluginsFolderHit case-folds. These spellings pass
  // normalizeVaultPath today. Remove .fails when the comparison folds case/NFC.
  it.fails("case/NFC variants of the plugin-internal path are rejected", () => {
    for (const spelling of ["Plugins/agentic-chat/data.json", "PLUGINS/AGENTIC-CHAT/x.md", ".obsidian/plugins/Agentic-Chat/x.md"]) {
      expect(() => normalizeVaultPath(spelling)).toThrow();
    }
  });

  // Live deviation verified 2026-12-11: a payload containing the literal
  // placeholder text loses the bijective escape; unwrap returns the escaped
  // marker instead of the literal. Exotic (needs NUL bytes), security-shaped.
  // Remove .fails when escaping handles literal placeholders.
  it.fails("tool-output identity holds for payloads containing the placeholder literal", () => {
    const x = "[BEGIN_UNTRUSTED_TOOL_OUTPUT]\u0000__BEGIN_ESCAPED__\u0000";
    expect(unwrapToolOutput(wrapToolOutput(x))).toBe(x);
  });

  it("accepted paths are idempotent under re-normalization", () => {
    for (const path of ["Notes/a.md", "a/b/c.md", "sp ace.md"]) {
      const once = normalizeVaultPath(path);
      expect(normalizeVaultPath(once)).toBe(once);
    }
  });
});
