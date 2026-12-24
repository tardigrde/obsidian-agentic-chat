import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Each test spawns a gate several times over a copy of src/: allow for a busy machine.
const GATE_TIMEOUT_MS = 30_000;

// Each gate must be able to fail (BRAIN-44 R1). These run the real scripts in a
// copy of the repo files they read, once clean and once with a planted defect.
const REPO = process.cwd();
const RELEASE = path.join(REPO, "scripts/verify-release.mjs");
const MOBILE = path.join(REPO, "scripts/verify-mobile-compat.mjs");

function run(script: string, cwd: string) {
  const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("release gates can fail", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "release-gates-"));
    for (const file of ["manifest.json", "versions.json", "README.md"]) cpSync(path.join(REPO, file), path.join(dir, file));
    cpSync(path.join(REPO, "src"), path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "main.js"), 'var x = require("obsidian");\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("verify-release passes a clean bundle and fails each planted defect", () => {
    expect(run(RELEASE, dir).status).toBe(0);

    writeFileSync(path.join(dir, "main.js"), 'var fs = require("node:fs");\n');
    expect(run(RELEASE, dir)).toMatchObject({ status: 1, output: expect.stringContaining("node:fs") });

    writeFileSync(path.join(dir, "main.js"), "globalThis.__AGENTIC_CHAT_E2E_TURNS__ = [];\n");
    expect(run(RELEASE, dir)).toMatchObject({ status: 1, output: expect.stringContaining("WDIO scripted model stream hook") });

    writeFileSync(path.join(dir, "main.js"), 'var x = require("obsidian");\n');
    writeFileSync(path.join(dir, "versions.json"), "{}\n");
    expect(run(RELEASE, dir)).toMatchObject({ status: 1, output: expect.stringContaining("versions.json maps") });
  }, GATE_TIMEOUT_MS);

  it("verify-mobile-compat passes the real sources and fails a desktop-only import", () => {
    expect(run(MOBILE, dir)).toMatchObject({ status: 0 });

    writeFileSync(path.join(dir, "src", "planted.ts"), 'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n');
    expect(run(MOBILE, dir)).toMatchObject({ status: 1, output: expect.stringContaining("src/planted.ts") });

    rmSync(path.join(dir, "src", "planted.ts"));
    const component = path.join(dir, "src", "planted.svelte");
    writeFileSync(component, '<script lang="ts">\n  // process.env is fine in a comment\n</script>\n<button onclick={() => window.open("x")}>x</button>\n');
    expect(run(MOBILE, dir)).toMatchObject({ status: 1, output: expect.stringContaining("src/planted.svelte:4 uses window.open") });
    expect(run(MOBILE, dir).output).not.toContain("process");
    rmSync(component);

    const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...manifest, isDesktopOnly: true }));
    expect(run(MOBILE, dir)).toMatchObject({ status: 1, output: expect.stringContaining("isDesktopOnly=false") });
  }, GATE_TIMEOUT_MS);
});
