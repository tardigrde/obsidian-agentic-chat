import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditWorktree } from "../../scripts/delegate-work.mjs";

const roots: string[] = [];

/** A main checkout with node_modules, and a worktree whose node_modules links to it. */
function fixture() {
  const base = mkdtempSync(path.join(tmpdir(), "delegate-work-"));
  roots.push(base);
  const main = path.join(base, "repo");
  const dir = path.join(base, "repo-worktrees", "w1");
  mkdirSync(path.join(main, "node_modules"), { recursive: true });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(dir, ".gitignore"), "node_modules\ncoverage/\n");
  writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(dir, "package.json"), "{}\n");
  mkdirSync(path.join(dir, "scripts"));
  writeFileSync(path.join(dir, "scripts", "verify.mjs"), "\n");
  git("add", ".");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "a");
  symlinkSync(path.join(main, "node_modules"), path.join(dir, "node_modules"));
  return { main, dir };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("delegate work: the audit after a worker run", () => {
  it("passes product changes, tests and ignored output", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(path.join(f.dir, "src", "a.test.ts"), "\n");
    mkdirSync(path.join(f.dir, "coverage"));
    writeFileSync(path.join(f.dir, "coverage", "x.json"), "{}");
    const audit = auditWorktree({ ...f, scope: "product" });
    expect(audit.changed).toEqual(expect.arrayContaining(["src/a.ts", "src/a.test.ts", "coverage/x.json"]));
    expect(audit.flagged).toEqual([]);
  });

  it("flags files that would run code outside the sandbox: mise, direnv, npm, git config, also when nested or ignored", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "mise.toml"), "[env]\n");
    writeFileSync(path.join(f.dir, ".envrc"), "\n");
    mkdirSync(path.join(f.dir, "src", "sub"));
    writeFileSync(path.join(f.dir, "src", "sub", ".npmrc"), "\n");
    writeFileSync(path.join(f.dir, ".gitattributes"), "* filter=x\n");
    writeFileSync(path.join(f.dir, "package.json"), '{"scripts":{}}\n');
    mkdirSync(path.join(f.dir, "coverage"));
    writeFileSync(path.join(f.dir, "coverage", ".npmrc"), "\n");
    const { flagged } = auditWorktree({ ...f, scope: "product" });
    expect(flagged).toEqual(expect.arrayContaining(["mise.toml", ".envrc", "src/sub/.npmrc", ".gitattributes", "package.json", "coverage/.npmrc"]));
  });

  it("flags scripts/ in scope product but not in scope tooling", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "scripts", "verify.mjs"), "// changed\n");
    expect(auditWorktree({ ...f, scope: "product" }).flagged).toEqual(["scripts/verify.mjs"]);
    expect(auditWorktree({ ...f, scope: "tooling" }).flagged).toEqual([]);
  });

  it("flags a node_modules that is no longer the link to the main checkout", () => {
    const f = fixture();
    rmSync(path.join(f.dir, "node_modules"));
    mkdirSync(path.join(f.dir, "node_modules"));
    expect(auditWorktree({ ...f, scope: "product" }).flagged).toEqual(["node_modules (no longer the link to the main checkout)"]);
  });
});
