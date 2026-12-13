import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** The `.ts` files under `dir` (relative to the repo root), recursively. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

/** Module specifiers a file imports or re-exports from. */
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s+["']([^"']+)["']/g)].map((match) => match[1]);
}

describe("layering (#638)", () => {
  it("session code does not import from ui/: shared helpers live in a core folder", () => {
    const offenders = sourceFiles("src/session").filter((file) => importsOf(file).some((spec) => /(^|\/)ui\//.test(spec)));
    expect(offenders).toEqual([]);
  });

  it("the pure prompt and approval rules import nothing from obsidian or ui/", () => {
    for (const file of ["src/agent/prompt-context.ts", "src/agent/approval-policy.ts", "src/agent/message-content.ts"]) {
      const specs = importsOf(file);
      expect(specs.filter((spec) => spec === "obsidian" || /(^|\/)ui\//.test(spec)), file).toEqual([]);
    }
  });
});
