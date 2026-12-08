import { describe, expect, it } from "vitest";
import { guardResult, guardViolations, parseClaims, testBlock } from "../scripts/claims.mjs";

const table = (...rows: string[]) => ["# J", "", "## Claims", "", "| ID | Claim | Status | Tests |", "|---|---|---|---|", ...rows, "", "## Sub-features", ""].join("\n");
const TEST_FILE = [
  'describe("x", () => {',
  '  it("keeps the key secret", () => {',
  "    expect(secret()).toBe(1);",
  "  });",
  "",
  '  it("other", () => {});',
  "});",
].join("\n");

const agreed = "| SET-1 | An API key is never written to data.json. | agreed 2026-12-04 | `test/s.test.ts#keeps the key secret` |";
const draft = "| SET-2 | A changed setting survives a reload. | draft | NONE |";

function guardAll(baseRows: string[], headRows: string[], headTest = TEST_FILE) {
  return guardResult({
    baseClaims: parseClaims(table(...baseRows), "settings.md"),
    headClaims: parseClaims(table(...headRows), "settings.md"),
    readBase: (file: string) => (file === "test/s.test.ts" ? TEST_FILE : null),
    readHead: (file: string) => (file === "test/s.test.ts" ? headTest : null),
  });
}

function guard(baseRows: string[], headRows: string[], headTest = TEST_FILE) {
  return guardViolations({
    baseClaims: parseClaims(table(...baseRows), "settings.md"),
    headClaims: parseClaims(table(...headRows), "settings.md"),
    readBase: (file: string) => (file === "test/s.test.ts" ? TEST_FILE : null),
    readHead: (file: string) => (file === "test/s.test.ts" ? headTest : null),
  });
}

describe("claims", () => {
  it("parses a claims table: ID, text, status, and cited tests", () => {
    const [claim, other] = parseClaims(table(agreed, draft), "settings.md");
    expect(claim).toMatchObject({ id: "SET-1", agreed: true, tests: [{ path: "test/s.test.ts", anchor: "keeps the key secret" }] });
    expect(other).toMatchObject({ id: "SET-2", agreed: false, tests: [], testsCell: "NONE" });
  });

  it("takes the source of one test, to its closing line", () => {
    expect(testBlock(TEST_FILE, "keeps the key secret")).toBe('  it("keeps the key secret", () => {\n    expect(secret()).toBe(1);\n  });');
    expect(testBlock(TEST_FILE, "missing")).toBeNull();
  });

  it("finds a title only as the test's first argument, and a one-line test alone", () => {
    const text = ['it("other", () => body("keeps the key secret"));', 'it("keeps the key secret", () => check());', 'describe("y", () => {', '  it("two", () => check());', "});"].join("\n");
    expect(testBlock(text, "keeps the key secret")).toBe('it("keeps the key secret", () => check());');
    expect(testBlock("it.each([1])(\"routes %s\", () => {});", "routes %s")).toBeNull();
    // A skipped or commented-out test never runs, so a claim cannot cite it.
    // Built in parts, so the repo's skip rule does not read it as a skipped test.
    const skipped = `it${".skip"}("a", () => {});\n// it("b", () => {});`;
    expect(testBlock(skipped, "a")).toBeNull();
    expect(testBlock(skipped, "b")).toBeNull();
    // A bracket inside a string does not hide a one-line test.
    expect(testBlock('it("c", () => expect("(").toBe("("));\nit("d", () => {});', "c")).toBe('it("c", () => expect("(").toBe("("));');
    // A test whose closer the guard does not know is not findable, never "the rest of the file".
    expect(testBlock('it("e", function () {\n  x();\n}.bind(this));\nit("f", () => {});', "e")).toBeNull();
  });

  it("lets drafts change freely", () => {
    expect(guard([agreed, draft], [agreed, draft.replace("survives", "stays after")])).toEqual([]);
    expect(guard([agreed, draft], [agreed])).toEqual([]);
  });

  it("flags an agreed claim that is edited, removed, or newly agreed", () => {
    expect(guard([agreed], [agreed.replace("never", "not")])).toEqual(["agreed claim SET-1 was changed"]);
    expect(guard([agreed], [])).toEqual(["agreed claim SET-1 was removed"]);
    expect(guard([draft], [draft.replace("| draft | NONE |", "| agreed 2026-12-05 | `test/s.test.ts#other` |")])).toEqual(["claim SET-2 became agreed"]);
  });

  it("blocks a test cited by an agreed claim that is gone, notes one that is edited, and ignores other tests", () => {
    expect(guardAll([agreed], [agreed], TEST_FILE.replace("toBe(1)", "toBe(2)")).notes).toEqual([
      'test "keeps the key secret" (test/s.test.ts), cited by agreed claim SET-1, was edited: check that the claim still holds',
    ]);
    expect(guard([agreed], [agreed], TEST_FILE.replace("toBe(1)", "toBe(2)"))).toEqual([]);
    expect(guard([agreed], [agreed], TEST_FILE.replace("keeps the key secret", "renamed"))).toEqual([
      'test "keeps the key secret" (test/s.test.ts), cited by agreed claim SET-1, is gone',
    ]);
    expect(guard([agreed], [agreed], TEST_FILE.replace('it("other", () => {});', 'it("other", () => { expect(1).toBe(1); });'))).toEqual([]);
  });

  describe("a cited test that gets weaker is a violation, not a note", () => {
    const BASE = [
      'describe("x", () => {',
      '  it("keeps the key secret", () => {',
      '    expect(read("data.json")).not.toContain("sk-secret-123");',
      '    expect(status()).toBe("saved");',
      "  });",
      "});",
    ].join("\n");
    const weaker = (head: string) =>
      guardViolations({
        baseClaims: parseClaims(table(agreed), "settings.md"),
        headClaims: parseClaims(table(agreed), "settings.md"),
        readBase: (file: string) => (file === "test/s.test.ts" ? BASE : null),
        readHead: (file: string) => (file === "test/s.test.ts" ? head : null),
      });

    it("flags a strict matcher swapped for toBeDefined or toBeTruthy", () => {
      expect(weaker(BASE.replace('toBe("saved")', "toBeDefined()"))).toEqual([expect.stringContaining("got weaker")]);
      expect(weaker(BASE.replace('toBe("saved")', "toBeTruthy()"))).toEqual([expect.stringContaining("got weaker")]);
    });

    it("flags a removed assertion and a removed expected literal", () => {
      expect(weaker(BASE.replace('    expect(status()).toBe("saved");\n', ""))).toEqual([expect.stringContaining("got weaker")]);
      expect(weaker(BASE.replace('"sk-secret-123"', "key"))).toEqual([expect.stringContaining("got weaker")]);
    });

    it("lets a test change an expected value or add assertions", () => {
      expect(weaker(BASE.replace('toBe("saved")', 'toBe("stored")'))).toEqual([]);
      expect(weaker(BASE.replace('"saved"', '"saved"').replace("  });", '    expect(extra()).toBe("more");\n  });'))).toEqual([]);
    });
  });
});

describe("claims guard on a real repository", () => {
  it("fails an agreed-claim edit without the label and passes it with the label", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { runGuard } = await import("../scripts/check-claims-guard.mjs");
    const root = mkdtempSync(path.join(os.tmpdir(), "claims-guard-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8" }).trim();
    try {
      mkdirSync(path.join(root, ".agents/skills/app/features"), { recursive: true });
      mkdirSync(path.join(root, "test"));
      writeFileSync(path.join(root, "test/s.test.ts"), TEST_FILE);
      writeFileSync(path.join(root, ".agents/skills/app/features/settings.md"), table(agreed));
      git("init", "-q");
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      expect(runGuard({ base, labels: [], cwd: root }).ok).toBe(true);
      // An edited cited test passes with a note; a renamed one (gone) blocks.
      writeFileSync(path.join(root, "test/s.test.ts"), TEST_FILE.replace("toBe(1)", "toBe(2)"));
      expect(runGuard({ base, labels: [], cwd: root })).toMatchObject({ ok: true, violations: [], notes: [expect.stringContaining("was edited")] });
      writeFileSync(path.join(root, "test/s.test.ts"), TEST_FILE.replace("keeps the key secret", "renamed"));
      const blocked = runGuard({ base, labels: [], cwd: root });
      expect(blocked).toMatchObject({ ok: false, approved: false });
      expect(blocked.violations).toEqual(['test "keeps the key secret" (test/s.test.ts), cited by agreed claim SET-1, is gone']);
      expect(runGuard({ base, labels: ["claims-approved"], cwd: root })).toMatchObject({ ok: true, approved: true });
      // A base that git cannot read fails the guard instead of passing it.
      expect(() => runGuard({ base: "0".repeat(40), labels: [], cwd: root })).toThrow();
      // A journey file the base lists but git cannot read fails it too, instead of dropping its claims.
      const blob = git("rev-parse", `${base}:.agents/skills/app/features/settings.md`);
      rmSync(path.join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
      expect(() => runGuard({ base, labels: [], cwd: root })).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
