import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const FILES = ["package.json", "package-lock.json", "manifest.json", "versions.json"];
const NEXT = "99.0.0-rc.1";
let dir = "";

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("scripts/version-bump.mjs", () => {
  it("changes only the version lines of the release files", () => {
    dir = mkdtempSync(join(tmpdir(), "version-bump-"));
    for (const file of FILES) copyFileSync(file, join(dir, file));
    const before = new Map(FILES.map((file) => [file, readFileSync(join(dir, file), "utf8")]));
    const current = (JSON.parse(before.get("manifest.json") as string) as { version: string }).version;
    const minApp = (JSON.parse(before.get("manifest.json") as string) as { minAppVersion: string }).minAppVersion;

    execFileSync(process.execPath, [resolve("scripts/version-bump.mjs"), NEXT], { cwd: dir });

    const after = (file: string): string => readFileSync(join(dir, file), "utf8");
    for (const file of ["package.json", "manifest.json"]) {
      expect(after(file)).toBe((before.get(file) as string).replace(`"version": "${current}"`, `"version": "${NEXT}"`));
    }
    const lock = JSON.parse(after("package-lock.json")) as { version: string; packages: Record<string, { version: string }> };
    expect([lock.version, lock.packages[""].version]).toEqual([NEXT, NEXT]);
    const oldLines = (before.get("package-lock.json") as string).split("\n");
    const changedLockLines = after("package-lock.json")
      .split("\n")
      .filter((line, index) => line !== oldLines[index]);
    expect(changedLockLines).toHaveLength(2);
    expect((JSON.parse(after("versions.json")) as Record<string, string>)[NEXT]).toBe(minApp);
  });
});
