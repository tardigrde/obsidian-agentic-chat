import { describe, expect, it } from "vitest";
import { formatGrepMatches, grepContent, matchesFindPattern } from "../../../src/vault/search";

describe("matchesFindPattern", () => {
  it("matches by case-insensitive substring", () => {
    expect(matchesFindPattern("Projects/Ideas.md", "ideas")).toBe(true);
    expect(matchesFindPattern("Projects/Ideas.md", "todo")).toBe(false);
  });

  it("matches simple glob patterns anchored to the whole path", () => {
    expect(matchesFindPattern("Daily/2026-06-13.md", "Daily/*.md")).toBe(true);
    expect(matchesFindPattern("Daily/2026-06-13.md", "*.txt")).toBe(false);
    expect(matchesFindPattern("a/b.md", "a/?.md")).toBe(true);
  });

  it("A08-M29: caseSensitive applies to file-name substring and glob matches", () => {
    expect(matchesFindPattern("Projects/Ideas.md", "ideas", { caseSensitive: true })).toBe(false);
    expect(matchesFindPattern("Projects/Ideas.md", "Ideas", { caseSensitive: true })).toBe(true);
    expect(matchesFindPattern("Daily/2026-06-13.MD", "Daily/*.md", { caseSensitive: true })).toBe(false);
    expect(matchesFindPattern("Daily/2026-06-13.md", "Daily/*.md", { caseSensitive: true })).toBe(true);
  });
});

describe("A08-M28 NFC/NFD search", () => {
  it("matches accented names and content across normalization forms", () => {
    const nfc = "café";
    const nfd = nfc.normalize("NFD");
    expect(grepContent("note.md", `le ${nfc} est ouvert`, nfd)).toHaveLength(1);
    expect(grepContent("note.md", `le ${nfd} est ouvert`, nfc)).toHaveLength(1);
    expect(matchesFindPattern(`Notes/${nfc}.md`, nfd)).toBe(true);
    expect(matchesFindPattern(`Notes/${nfd}.md`, nfc)).toBe(true);
  });

  it("matches a regex across normalization forms", () => {
    const nfc = "café";
    const nfd = nfc.normalize("NFD");
    expect(grepContent("note.md", `le ${nfd} est ouvert`, nfc, { regex: true })).toHaveLength(1);
    expect(grepContent("note.md", `le ${nfc} est ouvert`, nfd, { regex: true })).toHaveLength(1);
  });
});

describe("grepContent", () => {
  const content = "alpha\nBeta line\ngamma\nbeta again";

  it("finds literal matches case-insensitively by default", () => {
    const matches = grepContent("note.md", content, "beta");
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({ path: "note.md", lineNumber: 2 });
  });

  it("respects caseSensitive", () => {
    expect(grepContent("note.md", content, "beta", { caseSensitive: true })).toHaveLength(1);
  });

  it("supports regex matching and a match cap", () => {
    // Case-insensitive by default: "^beta" matches both "Beta line" and "beta again".
    expect(grepContent("note.md", content, "^beta", { regex: true })).toHaveLength(2);
    // Case-sensitive anchors to the lowercase line only.
    expect(grepContent("note.md", content, "^beta", { regex: true, caseSensitive: true })).toHaveLength(1);
    expect(grepContent("note.md", content, "a", { maxMatches: 1 })).toHaveLength(1);
  });

  it("V1 (#577): a zero match cap returns no matches", () => {
    expect(grepContent("note.md", content, "beta", { maxMatches: 0 })).toEqual([]);
  });

  it("V1 (#577): no shown matches with truncated=true says truncated, not no matches", () => {
    expect(formatGrepMatches([], true)).toBe("[Matches truncated.]");
    expect(formatGrepMatches([], false)).toBe("No matches.");
  });

  it("throws a clear error for an invalid regex instead of a raw SyntaxError", () => {
    expect(() => grepContent("note.md", content, "(", { regex: true })).toThrow(/^Invalid regular expression: (?!Invalid regular expression)/);
  });
});

describe("search hit zones", () => {
  // The model can tell a frontmatter or code-block hit from a body hit without
  // opening each note (#541: it called `properties` on every hit).
  const note = [
    "---",
    "summary: Zephyr notes",
    "---",
    "Zephyr in the body.",
    "```text",
    "Zephyr",
    "```",
    "~~~~",
    "``` not a close",
    "Zephyr tilde",
    "~~~~",
    "Zephyr again",
  ].join("\n");

  it("labels each hit with its zone", () => {
    const text = formatGrepMatches(grepContent("a.md", note, "Zephyr"), false);
    expect(text.split("\n")).toEqual([
      "a.md:2 (frontmatter): summary: Zephyr notes",
      "a.md:4: Zephyr in the body.",
      "a.md:6 (code block): Zephyr",
      "a.md:10 (code block): Zephyr tilde",
      "a.md:12: Zephyr again",
    ]);
  });

  it("ends frontmatter only at a column-0 '---' (not an indented one, not '...')", () => {
    const yaml = "---\ndescription: |\n  ---\n  Zephyr in yaml\n---\nZephyr body";
    expect(formatGrepMatches(grepContent("c.md", yaml, "Zephyr"), false).split("\n")).toEqual([
      "c.md:4 (frontmatter):   Zephyr in yaml",
      "c.md:6: Zephyr body",
    ]);
    const dots = "---\ntitle: x\n...\nZephyr after\n---\nZephyr body";
    expect(formatGrepMatches(grepContent("d.md", dots, "Zephyr"), false).split("\n")).toEqual([
      "d.md:4 (frontmatter): Zephyr after",
      "d.md:6: Zephyr body",
    ]);
  });

  it("reads a '---' later in the note as a rule, not as frontmatter", () => {
    const text = formatGrepMatches(grepContent("b.md", "Intro\n---\nZephyr\n---", "Zephyr"), false);
    expect(text).toBe("b.md:3: Zephyr");
  });
});
