import { describe, expect, it } from "vitest";
import * as vaultPath from "../../../src/vault/path";

/**
 * G1 owner: the one canonical spelling of a vault path for rule matching.
 * It is the function the ignore matcher used privately; it now lives next to the
 * other vault path rules in src/vault/path.ts so a fix lands in one place.
 */
/** The function under test, or undefined while it is not exported: a missing export must fail an assertion, not throw. */
function canonicalVaultPath(input: string): string | undefined {
  const fn = (vaultPath as { canonicalVaultPath?: (path: string) => string }).canonicalVaultPath;
  return typeof fn === "function" ? fn(input) : undefined;
}

describe("canonicalVaultPath", () => {
  const CASES: Array<[string, string, string]> = [
    ["plain", "Private/secret.md", "Private/secret.md"],
    ["backslashes", "Private\\secret.md", "Private/secret.md"],
    ["leading ./", "./Private/secret.md", "Private/secret.md"],
    ["inner ./", "Notes/./Private/secret.md", "Notes/Private/secret.md"],
    ["doubled slash", "Private//secret.md", "Private/secret.md"],
    ["leading slash", "/Private/secret.md", "Private/secret.md"],
    ["trailing slash", "Private/", "Private"],
    ["empty", "", ""],
    ["root", "/", ""],
    ["case is kept", "PRIVATE/Secret.md", "PRIVATE/Secret.md"],
    ["a leading space is kept", " Private/secret.md", " Private/secret.md"],
    // A08-M7: Windows drops a trailing dot or space of each segment.
    ["a trailing dot of a folder is dropped", "Private./secret.md", "Private/secret.md"],
    ["a trailing space of a folder is dropped", "Private /secret.md", "Private/secret.md"],
    ["a trailing dot and space of the file name is dropped", "Private/secret.md. ", "Private/secret.md"],
    ["several trailing dots are dropped", ".obsidian.../plugins/x.json", ".obsidian/plugins/x.json"],
    ["a segment of only dots is no name", "Notes/.../Private/secret.md", "Notes/Private/secret.md"],
    ["a leading dot is part of the name", ".git/config", ".git/config"],
    ["a compatibility character is kept (NFC, not NFKC)", "ﬁle/secret.md", "ﬁle/secret.md"],
    // Today a .. segment is dropped, not resolved: Notes/../Private/x.md reads as Notes/Private/x.md.
    ["a .. segment is dropped", "Notes/../Private/secret.md", "Notes/Private/secret.md"],
  ];
  for (const [name, input, expected] of CASES) {
    it(`${name}`, () => {
      expect(canonicalVaultPath(input)).toBe(expected);
    });
  }

  it("turns an NFD spelling into NFC", () => {
    const nfd = "Café/secret.md".normalize("NFD");
    expect(nfd).not.toBe("Café/secret.md".normalize("NFC"));
    expect(canonicalVaultPath(nfd)).toBe("Café/secret.md".normalize("NFC"));
  });
});
