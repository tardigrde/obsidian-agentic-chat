import { describe, expect, it } from "vitest";
import { createIgnoreMatcher } from "../../../src/vault/ignore";
import { createPrivateMatcher } from "../../../src/vault/private-rules";
import { validateIgnoreRules } from "../../../src/settings-validation";

/**
 * G1 (vault path identity), contract rows. The question: is this spelling the
 * same file as the one the rule names? The two matchers that answer it (the
 * ignore matcher and the private matcher) must agree with the user's rule, and
 * the Ignored-paths validator must only save rules that the matcher applies.
 *
 * The first block pins what works today, so a move behind one owner cannot
 * lose it. The last block holds the rows of fixed bugs (finding id first), which
 * were `it.fails` rows until the fix (docs/development/testing.md).
 */

const matchers = {
  ignore: createIgnoreMatcher(["Private/"]),
  private: createPrivateMatcher("Private/", ".obsidian"),
};

describe("G1 today: spellings that already reach the rule", () => {
  const SPELLINGS: Array<[string, string]> = [
    ["plain", "Private/secret.md"],
    ["backslashes", "Private\\secret.md"],
    ["leading ./", "./Private/secret.md"],
    ["doubled slash", "Private//secret.md"],
    ["leading slash", "/Private/secret.md"],
    ["other case", "PRIVATE/Secret.md"],
    ["a .. segment", "Notes/../Private/secret.md"],
  ];
  for (const [name, spelling] of SPELLINGS) {
    for (const [kind, matcher] of Object.entries(matchers)) {
      it(`${kind} matcher hides the ${name} spelling`, () => {
        expect(matcher(spelling)).toBe(true);
      });
    }
  }

  it("does not hide a sibling that only starts with the folder name", () => {
    for (const matcher of Object.values(matchers)) {
      expect(matcher("Privateer/notes.md")).toBe(false);
      expect(matcher("Notes/public.md")).toBe(false);
    }
  });

  it("an NFC rule hides the NFD spelling of its folder", () => {
    const rule = "Café/".normalize("NFC");
    const nfd = "Café/secret.md".normalize("NFD");
    expect(nfd).not.toBe("Café/secret.md".normalize("NFC"));
    expect(createIgnoreMatcher([rule])(nfd)).toBe(true);
    expect(createPrivateMatcher(rule, ".obsidian")(nfd)).toBe(true);
  });
});

describe("G1 today: an anchored rule (it contains a slash) needs the spelling collapsed first", () => {
  // `Notes/Private/` is anchored to the vault root, so `./`, `//` and a leading `/` only match when
  // the matcher collapses them. The unanchored `Private/` rows above would match without that step.
  const anchored = {
    ignore: createIgnoreMatcher(["Notes/Private/"]),
    private: createPrivateMatcher("Notes/Private/", ".obsidian"),
  };
  const SPELLINGS: Array<[string, string]> = [
    ["plain", "Notes/Private/x.md"],
    ["leading ./", "./Notes/Private/x.md"],
    ["doubled slash", "Notes//Private/x.md"],
    ["leading slash", "/Notes/Private/x.md"],
    ["backslashes", "Notes\\Private\\x.md"],
  ];
  for (const [name, spelling] of SPELLINGS) {
    for (const [kind, matcher] of Object.entries(anchored)) {
      it(`${kind} matcher hides the ${name} spelling of an anchored rule`, () => {
        expect(matcher(spelling)).toBe(true);
      });
    }
  }

  it("does not hide the same folder name deeper in the tree", () => {
    for (const matcher of Object.values(anchored)) expect(matcher("Other/Notes/Private/x.md")).toBe(false);
  });
});

describe("G1 rule spelling: the matcher heals what the validator cannot refuse", () => {
  it("a rule typed with a leading ./ or a doubled slash names the same folder", () => {
    for (const rule of ["./Notes/Private/", "Notes//Private/", "././Notes/Private", "/Notes//Private/", "Notes///Private//", "Notes//Private//deep/"]) {
      const path = rule.includes("deep") ? "Notes/Private/deep/x.md" : "Notes/Private/x.md";
      expect(createIgnoreMatcher([rule])(path), rule).toBe(true);
      expect(createPrivateMatcher(rule, ".obsidian")(path), rule).toBe(true);
    }
  });

  it("a rule typed with a trailing dot or space names the folder the path side names", () => {
    for (const rule of ["Private./", "Notes/Private ./", "Notes/Private./", "Notes/./Private/", "Notes/.../Private/"]) {
      expect(createIgnoreMatcher([rule])("Notes/Private/x.md"), rule).toBe(true);
    }
    expect(createIgnoreMatcher(["Private./"])("Private./x.md")).toBe(true);
  });

  it("a rule with ./ or a doubled slash in front stays anchored at the vault root", () => {
    for (const rule of ["./Private/", "./Private", ".//Private/", ".../Private/"]) {
      const match = createIgnoreMatcher([rule]);
      expect(match("Private/x.md"), rule).toBe(true);
      expect(match("Notes/Private/x.md"), rule).toBe(false);
    }
    expect(createIgnoreMatcher(["./Secret.md"])("sub/Secret.md")).toBe(false);
  });

  it("a glob part is left as typed: a trailing dot does not widen it", () => {
    expect(createIgnoreMatcher(["Private*."])("Private/x.md")).toBe(false);
    expect(createIgnoreMatcher(["Private*."])("PrivateX/x.md")).toBe(false);
    expect(createIgnoreMatcher(["**."])("Private/x.md")).toBe(false);
    expect(createIgnoreMatcher(["a*."])("ab./x.md")).toBe(false);
  });

  it("a rule that is only ./ matches nothing, not everything", () => {
    expect(createIgnoreMatcher(["./"])("Notes/x.md")).toBe(false);
  });

  it("a rule with a backslash is refused at save time, with a message that says what to write", () => {
    const result = validateIgnoreRules("Private\\Secret.md");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("backslash");
  });

  it("a backslash in any rule of the list is refused, not only in the first", () => {
    expect(validateIgnoreRules("ok.md\nPrivate\\Secret.md").ok).toBe(false);
    expect(validateIgnoreRules("ok.md, Private\\Secret.md").ok).toBe(false);
  });

  it("a property rule may hold a backslash in its value, whatever its key looks like", () => {
    expect(validateIgnoreRules("status=C:\\temp").ok).toBe(true);
    expect(validateIgnoreRules("due-date=C:\\temp").ok).toBe(true);
    expect(validateIgnoreRules("my_key=C:\\temp").ok).toBe(true);
    // A character the property parser does not allow in a key makes it a path glob: refused.
    for (const key of ["my key", "a*b", "a?b", "a#b", "a[b", "a]b", "Private\\Secret"]) {
      expect(validateIgnoreRules(`${key}=C:\\temp`).ok, key).toBe(false);
    }
    // A backslash before the first = is a Windows path to a file with an = in its name, not a property.
    expect(validateIgnoreRules("Private\\Secret=2024.md").ok).toBe(false);
    // A slash in the "key" makes it a path glob, which a backslash can never match.
    expect(validateIgnoreRules("a/b=C:\\temp").ok).toBe(false);
  });

  it("a rule without a backslash is still saved", () => {
    expect(validateIgnoreRules("Private/Secret.md\n*.tmp").ok).toBe(true);
  });
});

describe("G1 fixed: ignore matching", () => {
  it("A08-M7: a trailing dot in a folder segment (Windows) still hides the folder", () => {
    expect(matchers.private("Private./secret.md")).toBe(true);
    expect(matchers.ignore("Private./secret.md")).toBe(true);
  });

  it("A08-M7: a trailing space in a folder segment (Windows) still hides the folder", () => {
    expect(matchers.private("Private /secret.md")).toBe(true);
    expect(matchers.ignore("Private /secret.md")).toBe(true);
  });

  it("A08-M7: a protected folder spelled with a trailing dot stays protected", () => {
    const matcher = createPrivateMatcher("", ".obsidian");
    expect(matcher(".obsidian./plugins/other/data.json")).toBe(true);
    expect(matcher(".git./config")).toBe(true);
  });

  // A12-M3: the validator promises that every saved rule is one the matcher applies.
  it("A12-M3: a rule with a backslash is refused at save time", () => {
    expect(validateIgnoreRules("Private\\Secret.md").ok).toBe(false);
  });

  for (const [rule, subject] of [
    ["./Private/", "Private/Secret.md"],
    ["Private//Secret.md", "Private/Secret.md"],
  ] as Array<[string, string]>) {
    it(`A12-M3: a rule typed as ${JSON.stringify(rule)} is saved and hides the path`, () => {
      expect(validateIgnoreRules(rule).ok).toBe(true);
      expect(createPrivateMatcher(rule)(subject)).toBe(true);
    });
  }
});
