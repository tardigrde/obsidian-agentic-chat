import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * G1 guard (vault path identity): the rule "which file does this path name"
 * lives in src/vault/path.ts and src/vault/path-lookup.ts. Code in src/ui/ that
 * looks up a file from a path the model, a link or the user typed goes through
 * findVaultFile / findVaultEntry, which heal an NFC/NFD spelling. A direct
 * `getAbstractFileByPath` or `getFileByPath` there skips that (A02-M6, A02-M12).
 *
 * The list below is every direct lookup in src/ui/ today, each with a reason it
 * is an exact lookup of a path that came from Obsidian itself. A new one fails
 * this test: use path-lookup, or add it here with its reason in the same PR.
 * The count is exact, so a removed lookup must leave the list too.
 */
const EXACT_LOOKUPS: Record<string, { count: number; why: string }> = {
  "src/ui/user-image-thumbs.ts": { count: 1, why: "the path was stored by the plugin itself when the image was attached" },
  "src/ui/assistant-markdown.ts": { count: 1, why: "fallback after the metadata cache link resolution (resolveLink heals first)" },
  "src/ui/context-builder.ts": { count: 3, why: "attachment chips and folder context: paths chosen in the picker; a name that is a real file wins over the folder: prefix and the #/^ subref (A01-M15, A01-M30)" },
  "src/ui/composer-controller.ts": { count: 1, why: "a chip path from the picker; the file is opened or checked, never written" },
};

/** Every spelling counts: `app.vault.getFileByPath`, a split line, a destructured name, `["getFileByPath"]`. */
export function countLookups(source: string): number {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
  return (code.match(/\b(?:getAbstractFileByPath|getFileByPath)\b/g) ?? []).length;
}

function listTs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listTs(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function directLookups(root = "src/ui"): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of listTs(root)) {
    const count = countLookups(readFileSync(file, "utf8"));
    if (count > 0) found[file.split(path.sep).join("/")] = count;
  }
  return found;
}

describe("vault path identity guard", () => {
  it("src/ui/ looks up a file by an exact path only where this list says it may", () => {
    const expected = Object.fromEntries(Object.entries(EXACT_LOOKUPS).map(([file, { count }]) => [file, count]));
    expect(directLookups()).toEqual(expected);
  });

  it("counts every spelling of a direct lookup", () => {
    expect(countLookups("app.vault.getFileByPath(p)")).toBe(1);
    expect(countLookups("app.vault.\n  getAbstractFileByPath(p)")).toBe(1);
    expect(countLookups("const { getFileByPath } = app.vault;")).toBe(1);
    expect(countLookups('app.vault["getFileByPath"](p)')).toBe(1);
    expect(countLookups("// app.vault.getFileByPath(p)\n/* getFileByPath */")).toBe(0);
    expect(countLookups("/** exact */ app.vault.getAbstractFileByPath(p)")).toBe(1);
    expect(countLookups("/*\n * app.vault.getFileByPath(p)\n */\nconst x = 1;")).toBe(0);
    expect(countLookups("findVaultEntry(app, p)")).toBe(0);
  });

  it("the scan reads nested folders and .tsx files", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "guard-"));
    try {
      mkdirSync(path.join(root, "a", "b"), { recursive: true });
      writeFileSync(path.join(root, "a", "b", "deep.ts"), "app.vault.getFileByPath(p);\n");
      writeFileSync(path.join(root, "view.tsx"), "app.vault.getAbstractFileByPath(p);\n");
      writeFileSync(path.join(root, "clean.ts"), "findVaultEntry(app, p);\n");
      const found = Object.keys(directLookups(root)).map((file) => path.relative(root, file.split("/").join(path.sep)));
      expect(found.sort()).toEqual([path.join("a", "b", "deep.ts"), "view.tsx"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("every exception has a reason", () => {
    for (const [file, { why }] of Object.entries(EXACT_LOOKUPS)) expect(why.length, file).toBeGreaterThan(20);
  });

  it("the healed lookups are used by the approval card and the step links", () => {
    for (const file of ["src/ui/approval-card.ts", "src/ui/vault-open.ts"]) {
      expect(readFileSync(file, "utf8"), file).toContain("findVaultEntry(");
    }
  });
});
