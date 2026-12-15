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
 * lose it. The `it.fails` rows are known bugs (finding id first): each one
 * flips to `it` in the PR that fixes it (docs/development/testing.md).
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

describe("G1 known bugs: ignore matching", () => {
  it.fails("A08-M7: a trailing dot in a folder segment (Windows) still hides the folder", () => {
    expect(matchers.private("Private./secret.md")).toBe(true);
    expect(matchers.ignore("Private./secret.md")).toBe(true);
  });

  it.fails("A08-M7: a trailing space in a folder segment (Windows) still hides the folder", () => {
    expect(matchers.private("Private /secret.md")).toBe(true);
    expect(matchers.ignore("Private /secret.md")).toBe(true);
  });

  it.fails("A08-M7: a protected folder spelled with a trailing dot stays protected", () => {
    const matcher = createPrivateMatcher("", ".obsidian");
    expect(matcher(".obsidian./plugins/other/data.json")).toBe(true);
    expect(matcher(".git./config")).toBe(true);
  });

  // A12-M3: the validator promises that every saved rule is one the matcher applies.
  for (const [rule, subject] of [
    ["Private\\Secret.md", "Private/Secret.md"],
    ["./Private/", "Private/Secret.md"],
    ["Private//Secret.md", "Private/Secret.md"],
  ] as Array<[string, string]>) {
    it.fails(`A12-M3: a rule typed as ${JSON.stringify(rule)} is refused at save time or hides the path`, () => {
      const refused = !validateIgnoreRules(rule).ok;
      const hides = createPrivateMatcher(rule)(subject);
      expect(refused || hides).toBe(true);
    });
  }
});
