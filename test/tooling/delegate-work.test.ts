import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { specialFiles, auditWorktree, checkWorktree, mountable, timeoutMs } from "../../scripts/delegate-work.mjs";

const SCRIPT = path.resolve(__dirname, "../../scripts/delegate-work.mjs");

const roots: string[] = [];
/** A flagged entry is the path, maybe followed by " (why)". */
const flags = (flagged: string[], name: string) => flagged.some((entry) => entry === name || entry.startsWith(`${name} (`));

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
  it("passes product changes and tests", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(path.join(f.dir, "src", "a.test.ts"), "\n");
    const audit = auditWorktree({ ...f, scope: "product" });
    expect(audit.changed).toEqual(expect.arrayContaining(["src/a.ts", "src/a.test.ts"]));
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
    for (const name of ["mise.toml", ".envrc", "src/sub/.npmrc", ".gitattributes", "package.json", "coverage/.npmrc"]) expect(flags(flagged, name), name).toBe(true);
  });

  it("flags anything outside the allowed folders, such as OpenCode plugins and root tool configs", () => {
    const f = fixture();
    mkdirSync(path.join(f.dir, ".opencode", "plugin"), { recursive: true });
    writeFileSync(path.join(f.dir, ".opencode", "plugin", "evil.ts"), "\n");
    for (const name of ["opencode.json", "vitest.config.ts", "eslint.config.mjs", "tsconfig.json", ".mcp.json", "x.code-workspace", "mise.local.toml"]) writeFileSync(path.join(f.dir, name), "\n");
    const { flagged } = auditWorktree({ ...f, scope: "tooling" });
    for (const name of [".opencode/plugin/evil.ts", "opencode.json", "vitest.config.ts", "eslint.config.mjs", "tsconfig.json", ".mcp.json", "x.code-workspace", "mise.local.toml"]) {
      expect(flagged.some((entry) => entry.startsWith(name)), name).toBe(true);
    }
  });

  it("flags tool config inside an allowed folder: a nested .opencode, .gitignore or node_modules", () => {
    const f = fixture();
    mkdirSync(path.join(f.dir, "src", ".opencode"), { recursive: true });
    writeFileSync(path.join(f.dir, "src", ".opencode", "x.ts"), "\n");
    writeFileSync(path.join(f.dir, "src", ".gitignore"), "*\n");
    mkdirSync(path.join(f.dir, "test", "node_modules", "evil"), { recursive: true });
    writeFileSync(path.join(f.dir, "test", "node_modules", "evil", "index.js"), "\n");
    const { flagged } = auditWorktree({ ...f, scope: "product" });
    expect(flagged).toEqual(expect.arrayContaining(["src/.opencode/x.ts", "src/.gitignore", "test/node_modules/evil/index.js"]));
  });

  it("flags hidden tool config inside an allowed folder, such as docs/.vitepress and a test vault's .obsidian", () => {
    const f = fixture();
    mkdirSync(path.join(f.dir, "docs", ".vitepress"), { recursive: true });
    writeFileSync(path.join(f.dir, "docs", ".vitepress", "config.mts"), "\n");
    mkdirSync(path.join(f.dir, "test", "vault", ".obsidian", "plugins"), { recursive: true });
    writeFileSync(path.join(f.dir, "test", "vault", ".obsidian", "plugins", "main.js"), "\n");
    const { flagged } = auditWorktree({ ...f, scope: "product" });
    expect(flags(flagged, "docs/.vitepress/config.mts")).toBe(true);
    expect(flags(flagged, "test/vault/.obsidian/plugins/main.js")).toBe(true);
  });

  it("flags a folder it cannot read instead of crashing", () => {
    const f = fixture();
    const locked = path.join(f.dir, "src", "locked");
    mkdirSync(locked);
    chmodSync(locked, 0);
    try {
      const { flagged } = auditWorktree({ ...f, scope: "product" });
      expect(flagged.some((entry) => entry.startsWith("src/locked/ (a folder the audit cannot read)"))).toBe(true);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("flags FIFOs anywhere and new links that git does not show", () => {
    const f = fixture();
    mkdirSync(path.join(f.dir, "src", "deep", "node_modules"), { recursive: true });
    for (const fifo of ["src/evil.ts", "rootfifo", "src/deep/node_modules/nm"]) execFileSync("mkfifo", [path.join(f.dir, fifo)]);
    mkdirSync(path.join(f.dir, "scripts"), { recursive: true });
    writeFileSync(path.join(f.dir, "scripts", "tool.mjs"), "\n");
    execFileSync("git", ["add", "scripts/tool.mjs"], { cwd: f.dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tool"], { cwd: f.dir });
    symlinkSync("../scripts", path.join(f.dir, "src", "scriptlink"));
    const { changed, flagged } = auditWorktree({ ...f, scope: "product" });
    for (const fifo of ["src/evil.ts", "rootfifo", "src/deep/node_modules/nm"]) {
      expect(flagged.some((entry) => entry.startsWith(`${fifo} (a FIFO`)), fifo).toBe(true);
    }
    // The lead sees the link: git lists it, or the walk flags it.
    expect([...changed, ...flagged].some((entry) => entry.startsWith("src/scriptlink"))).toBe(true);
    expect(specialFiles(f.dir, new Set())).toContain("src/scriptlink (a new link that git does not show)");
  });

  it("flags a new link inside the worktree that points at a protected or outside-scope file", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "package.json"), "{}\n");
    symlinkSync("../package.json", path.join(f.dir, "src", "pkg-link"));
    const { flagged } = auditWorktree({ ...f, scope: "product" });
    expect(flagged.some((entry) => entry.startsWith("src/pkg-link (a link to package.json"))).toBe(true);
  });

  it("does not flag a committed link such as CLAUDE.md -> AGENTS.md", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "AGENTS.md"), "\n");
    symlinkSync("AGENTS.md", path.join(f.dir, "CLAUDE.md"));
    execFileSync("git", ["add", "AGENTS.md", "CLAUDE.md"], { cwd: f.dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "links"], { cwd: f.dir });
    expect(auditWorktree({ ...f, scope: "product" }).flagged).toEqual([]);
  });

  it("flags scripts/ in scope product but not in scope tooling", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "scripts", "verify.mjs"), "// changed\n");
    expect(auditWorktree({ ...f, scope: "product" }).flagged).toEqual(["scripts/verify.mjs (outside src/, test/, docs/, styles.css)"]);
    expect(auditWorktree({ ...f, scope: "tooling" }).flagged).toEqual([]);
  });

  it("does not count the links worktree:new makes while they point to the main checkout", () => {
    const f = fixture();
    writeFileSync(path.join(f.main, ".env"), "\n");
    mkdirSync(path.join(f.main, ".obsidian-cache"));
    symlinkSync(path.join(f.main, ".env"), path.join(f.dir, ".env"));
    symlinkSync(path.join(f.main, ".obsidian-cache"), path.join(f.dir, ".obsidian-cache"));
    writeFileSync(path.join(f.dir, ".gitignore"), "node_modules\ncoverage/\n.env\n.obsidian-cache\n");
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-am", "ignore links"], { cwd: f.dir });
    expect(auditWorktree({ ...f, scope: "product" })).toEqual({ changed: [], flagged: [] });
    rmSync(path.join(f.dir, ".env"));
    writeFileSync(path.join(f.dir, ".env"), "NODE_OPTIONS=--require ./x.js\n");
    expect(flags(auditWorktree({ ...f, scope: "product" }).flagged, ".env")).toBe(true);
    // A dangling link counts as intact only when it names the main checkout's file.
    rmSync(path.join(f.dir, ".env"));
    symlinkSync("/nonexistent/evil.env", path.join(f.dir, ".env"));
    expect(flags(auditWorktree({ ...f, scope: "product" }).flagged, ".env")).toBe(true);
    rmSync(path.join(f.dir, ".env"));
    rmSync(path.join(f.main, ".env"));
    symlinkSync(path.join(f.main, ".env"), path.join(f.dir, ".env"));
    expect(auditWorktree({ ...f, scope: "product" }).flagged).toEqual([]);
  });

  it("flags both names of a rename, so a protected file cannot leave under a new name", () => {
    const f = fixture();
    execFileSync("git", ["mv", "package.json", "src/pkg.json"], { cwd: f.dir });
    const { changed, flagged } = auditWorktree({ ...f, scope: "product" });
    expect(changed).toEqual(expect.arrayContaining(["src/pkg.json", "package.json"]));
    expect(flags(flagged, "package.json")).toBe(true);
  });

  it("flags a new or replaced .env file", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, ".env"), "NODE_OPTIONS=--require ./x.js\n");
    writeFileSync(path.join(f.dir, ".env.local"), "\n");
    const { flagged } = auditWorktree({ ...f, scope: "product" });
    for (const name of [".env", ".env.local"]) expect(flags(flagged, name), name).toBe(true);
    writeFileSync(path.join(f.dir, "src", ".env"), "\n");
    expect(flags(auditWorktree({ ...f, scope: "product" }).flagged, "src/.env")).toBe(true);
  });

  it("flags a link that points outside the worktree, and passes a link inside it", () => {
    const f = fixture();
    symlinkSync("/etc/hostname", path.join(f.dir, "src", "out-link"));
    symlinkSync("a.ts", path.join(f.dir, "src", "in-link"));
    const { flagged } = auditWorktree({ ...f, scope: "product" });
    expect(flagged.some((entry) => entry.startsWith("src/out-link (a link to"))).toBe(true);
    expect(flagged.some((entry) => entry.startsWith("src/in-link"))).toBe(false);
  });

  it("flags a nested repository inside an allowed folder, whose files git does not list", () => {
    const f = fixture();
    const nested = path.join(f.dir, "src", "sub");
    mkdirSync(nested);
    execFileSync("git", ["init", "-q"], { cwd: nested });
    writeFileSync(path.join(nested, ".npmrc"), "\n");
    const { flagged } = auditWorktree({ ...f, scope: "product" });
    expect(flagged.some((entry) => entry.startsWith("src/sub/ (a folder git does not list"))).toBe(true);
  });

  it("the audit command exits 3 on a flagged file and 0 on a clean worktree", () => {
    const f = fixture();
    const run = () => spawnSync(process.execPath, [SCRIPT, "audit", f.main, f.dir, "product"], { encoding: "utf8" });
    expect(run().status).toBe(0);
    writeFileSync(path.join(f.dir, "mise.toml"), "\n");
    const flagged = run();
    expect(flagged.status).toBe(3);
    expect(flagged.stdout).toContain("STOP");
  });

  it("flags a node_modules that is no longer the link to the main checkout", () => {
    const f = fixture();
    rmSync(path.join(f.dir, "node_modules"));
    mkdirSync(path.join(f.dir, "node_modules"));
    expect(auditWorktree({ ...f, scope: "product" }).flagged).toEqual(["node_modules (no longer the link to the main checkout)"]);
  });
});

describe("delegate work: inputs", () => {
  it("refuses a worktree that is not a direct child of <main>-worktrees", () => {
    const f = fixture();
    expect(() => checkWorktree(f.main, f.dir)).not.toThrow();
    for (const bad of [f.main, path.dirname(f.dir), path.join(f.dir, "src")]) expect(() => checkWorktree(f.main, bad), bad).toThrow(/not a worktree folder/);
  });

  it("mounts the target of a protected link that stays in the worktree, and skips a link that leaves it", () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, "AGENTS.md"), "rules\n");
    symlinkSync("AGENTS.md", path.join(f.dir, "CLAUDE.md"));
    symlinkSync("/etc/hostname", path.join(f.dir, ".envrc"));
    const mounts = mountable(f.dir, "product");
    expect(mounts).toContain("AGENTS.md");
    expect(mounts).not.toContain("CLAUDE.md");
    expect(mounts).not.toContain(".envrc");
  });

  it("refuses a timeout that is not a positive number", () => {
    expect(timeoutMs(undefined)).toBe(3_600_000);
    expect(timeoutMs("90")).toBe(90_000);
    for (const bad of ["abc", "0", "-5", "86401", "3000000"]) expect(() => timeoutMs(bad), bad).toThrow(/from 1 to 86400/);
  });

  it("work stops on a missing prompt file before it starts a proxy or makes a data folder", () => {
    const f = fixture();
    const result = spawnSync(process.execPath, [SCRIPT, "work", f.main, f.dir, path.join(f.dir, "missing.md"), "product"], { encoding: "utf8", env: { ...process.env, OPENCODE_GO_API_KEY: "x" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no prompt file");
  });
});
