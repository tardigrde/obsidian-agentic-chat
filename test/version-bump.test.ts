import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      expect((JSON.parse(after(file)) as { version: string }).version).toBe(NEXT);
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

  it("fails and writes nothing when it cannot set the version", () => {
    dir = mkdtempSync(join(tmpdir(), "version-bump-"));
    for (const file of FILES) copyFileSync(file, join(dir, file));
    // Valid JSON without the "key": "value" spacing the script replaces.
    const compact = JSON.stringify(JSON.parse(readFileSync("package.json", "utf8")));
    writeFileSync(join(dir, "package.json"), compact);

    expect(() => execFileSync(process.execPath, [resolve("scripts/version-bump.mjs"), NEXT], { cwd: dir, stdio: "pipe" })).toThrow(
      /could not set the version/,
    );
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(compact);
  });

  it("writes no file when a later file cannot set the version", () => {
    dir = mkdtempSync(join(tmpdir(), "version-bump-"));
    for (const file of FILES) copyFileSync(file, join(dir, file));
    // A bad manifest comes after package.json in the script: package.json must
    // still stay untouched.
    const compactManifest = JSON.stringify(JSON.parse(readFileSync("manifest.json", "utf8")));
    writeFileSync(join(dir, "manifest.json"), compactManifest);
    const before = new Map(FILES.map((file) => [file, readFileSync(join(dir, file), "utf8")]));

    expect(() => execFileSync(process.execPath, [resolve("scripts/version-bump.mjs"), NEXT], { cwd: dir, stdio: "pipe" })).toThrow(
      /could not set the version/,
    );
    for (const file of FILES) expect(readFileSync(join(dir, file), "utf8")).toBe(before.get(file));
  });
});
