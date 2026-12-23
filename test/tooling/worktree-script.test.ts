import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

interface ClassifyInput {
  trackedChanges?: number;
  untrackedChanges?: number;
  prState?: "OPEN" | "MERGED" | "CLOSED" | null;
  merged?: boolean;
  recent?: boolean;
}

interface WorktreeScriptModule {
  classifyWorktree(input: ClassifyInput): string;
}

async function loadWorktreeScript(): Promise<WorktreeScriptModule> {
  return import(pathToFileURL(path.join(process.cwd(), "scripts/worktree.mjs")).href) as Promise<WorktreeScriptModule>;
}

describe("worktree helper", () => {
  it("passes its end-to-end self-test", () => {
    const result = spawnSync(process.execPath, [path.join(process.cwd(), "scripts/worktree.mjs"), "--self-test"], {
      encoding: "utf8",
      timeout: 120_000,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("SELF-TEST PASS");
  }, 120_000);

  it("skips linking node_modules when the main checkout is missing a named package", () => {
    const repo = makeDependencyRepo({});
    try {
      const created = runNew(repo, "missing-package");
      expect(created.linked).not.toContain("node_modules");
      expect(existsSync(path.join(created.path, "node_modules"))).toBe(false);
      expect(created.skipped.join("\n")).toContain("node_modules");
      expect(created.skipped.join("\n")).toContain("psychoscript");
      expect(created.skipped.join("\n")).toContain("npm ci --ignore-scripts");
    } finally {
      rmSync(path.dirname(repo), { recursive: true, force: true });
    }
  });

  it("skips linking node_modules when the main checkout has another version", () => {
    const repo = makeDependencyRepo({ psychoscript: "0.19.0", typebox: "1.4.11" });
    try {
      const created = runNew(repo, "old-version");
      expect(created.linked).not.toContain("node_modules");
      expect(existsSync(path.join(created.path, "node_modules"))).toBe(false);
      expect(created.skipped.join("\n")).toContain("psychoscript");
      expect(created.skipped.join("\n")).toContain("0.19.0");
      expect(created.skipped.join("\n")).toContain("0.20.0");
      expect(created.skipped.join("\n")).toContain("npm ci --ignore-scripts");
    } finally {
      rmSync(path.dirname(repo), { recursive: true, force: true });
    }
  });

  it("skips linking node_modules when a named devDependency is missing", () => {
    const repo = makeDependencyRepo({ psychoscript: "0.20.0" });
    try {
      const created = runNew(repo, "missing-dev");
      expect(created.linked).not.toContain("node_modules");
      expect(created.skipped.join("\n")).toContain("typebox");
      expect(created.skipped.join("\n")).toContain("npm ci --ignore-scripts");
    } finally {
      rmSync(path.dirname(repo), { recursive: true, force: true });
    }
  });

  it("skips linking node_modules when only an indirect package has another version", () => {
    const repo = makeDependencyRepo({ psychoscript: "0.20.0", typebox: "1.4.11", indirect: "1.0.0" });
    try {
      const created = runNew(repo, "old-indirect");
      expect(created.linked).not.toContain("node_modules");
      expect(created.skipped.join("\n")).toContain("indirect is 1.0.0 (lockfile 2.0.0)");
    } finally {
      rmSync(path.dirname(repo), { recursive: true, force: true });
    }
  });

  it("links node_modules when the main checkout matches the lockfile, also without an optional package", () => {
    const repo = makeDependencyRepo({ psychoscript: "0.20.0", typebox: "1.4.11", indirect: "2.0.0" });
    try {
      const created = runNew(repo, "matching");
      expect(created.linked).toContain("node_modules");
      expect(created.skipped).toEqual([]);
      expect(lstatSync(path.join(created.path, "node_modules")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(path.dirname(repo), { recursive: true, force: true });
    }
  });

  it("classifies cleanup buckets", async () => {
    const { classifyWorktree } = await loadWorktreeScript();

    expect(classifyWorktree({ trackedChanges: 1 })).toBe("hold-wip");
    expect(classifyWorktree({ untrackedChanges: 2 })).toBe("hold-scratch");
    expect(classifyWorktree({ prState: "OPEN" })).toBe("hold-open-pr");
    expect(classifyWorktree({ merged: true, recent: true })).toBe("safe");
    expect(classifyWorktree({ prState: "MERGED", recent: true })).toBe("safe");
    expect(classifyWorktree({ prState: "CLOSED" })).toBe("review");
    expect(classifyWorktree({ recent: true })).toBe("recent");
    expect(classifyWorktree({})).toBe("review");
  });
});

interface NewSummary {
  path: string;
  linked: string[];
  skipped: string[];
}

function makeDependencyRepo(installed: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "agentic-chat-worktree-deps-"));
  const repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "config"), { recursive: true });
  mkdirSync(path.join(repo, "node_modules"), { recursive: true });
  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "worktree-deps-test",
      version: "1.0.0",
      dependencies: { psychoscript: "0.20.0" },
      devDependencies: { typebox: "1.4.11" },
    }),
  );
  writeFileSync(
    path.join(repo, "package-lock.json"),
    JSON.stringify({
      name: "worktree-deps-test",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": {
          name: "worktree-deps-test",
          version: "1.0.0",
          dependencies: { psychoscript: "0.20.0" },
          devDependencies: { typebox: "1.4.11" },
        },
        "node_modules/psychoscript": { version: "0.20.0" },
        "node_modules/typebox": { version: "1.4.11" },
        "node_modules/indirect": { version: "2.0.0", dev: true },
        "node_modules/other-platform": { version: "1.0.0", optional: true },
      },
    }),
  );
  const installedPackages: Record<string, { version: string }> = {};
  for (const [name, version] of Object.entries(installed)) {
    installedPackages[`node_modules/${name}`] = { version };
  }
  writeFileSync(
    path.join(repo, "node_modules", ".package-lock.json"),
    JSON.stringify({
      name: "worktree-deps-test",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: installedPackages,
    }),
  );
  writeFileSync(path.join(repo, "config", "worktree-links"), "node_modules\n");
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "self-test@example.invalid"],
    ["config", "user.name", "Worktree Self Test"],
    ["add", "package.json", "package-lock.json", "config/worktree-links", ".gitignore"],
    ["commit", "-q", "-m", "init"],
  ]) {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  }
  return repo;
}

function runNew(repo: string, name: string): NewSummary {
  const result = spawnSync(
    process.execPath,
    [path.join(process.cwd(), "scripts/worktree.mjs"), "new", name, "--json"],
    { cwd: repo, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as NewSummary;
}
