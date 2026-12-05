import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPTS = path.resolve(__dirname, "../scripts");
const roots: string[] = [];

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A main checkout, a bare origin with `refs/pull/1/head`, and fake `gh` and `opencode`. */
function fixture(extraWorktrees: number) {
  const base = mkdtempSync(path.join(tmpdir(), "delegate-script-"));
  roots.push(base);
  const origin = path.join(base, "origin.git");
  const main = path.join(base, "repo");
  git(base, "init", "-q", "--bare", origin);
  git(base, "init", "-q", "-b", "main", main);
  git(main, "config", "user.email", "t@example.com");
  git(main, "config", "user.name", "t");
  git(main, "remote", "add", "origin", origin);
  writeFileSync(path.join(main, "a.txt"), "a");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "a");
  git(main, "checkout", "-q", "-b", "pr");
  writeFileSync(path.join(main, "a.txt"), "b");
  git(main, "commit", "-q", "-am", "b");
  const prHead = git(main, "rev-parse", "HEAD");
  git(main, "push", "-q", "origin", "main:refs/heads/main", "pr:refs/pull/1/head");
  git(main, "checkout", "-q", "main");
  // A copy, not a link: the scripts test their own path against `import.meta.url`.
  cpSync(SCRIPTS, path.join(main, "scripts"), { recursive: true });
  const trees = path.join(base, "repo-worktrees");
  mkdirSync(trees);
  // Long names make `git worktree list --porcelain` output large (over the pipe buffer).
  for (let i = 1; i < extraWorktrees; i += 1) git(main, "worktree", "add", "-q", "--detach", path.join(trees, `x${i}-${"n".repeat(240)}`));
  if (extraWorktrees > 0) git(main, "worktree", "add", "-q", "--detach", path.join(trees, "w0"));
  const bin = path.join(base, "bin");
  mkdirSync(bin);
  const comments = path.join(base, "comments.txt");
  writeFileSync(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash
case "$*" in
  *headRefOid*) echo ${prHead} ;;
  *"pr checks"*) echo "ci,e2e" ;;
  "pr view"*comments*) ;;
  "pr comment"*) cp "$5" ${comments} ;;
esac
`,
  );
  writeFileSync(path.join(bin, "opencode"), "#!/usr/bin/env bash\necho reviewer-output-line\nexit 0\n");
  for (const name of ["gh", "opencode"]) chmodSync(path.join(bin, name), 0o755);
  return { main, trees, bin, prHead, comments };
}

function runDelegate(f: ReturnType<typeof fixture>, args: string[]) {
  return spawnSync("bash", [path.join(SCRIPTS, "delegate.sh"), ...args], {
    cwd: f.main,
    encoding: "utf8",
    env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}`, DELEGATE_OPENCODE_WAIT: "1" },
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("delegate.sh", () => {
  it("finds the main checkout when there are many worktrees", () => {
    const f = fixture(80);
    const result = runDelegate(f, ["review", "1", "missing-tree", "x"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`no worktree ${f.trees}/missing-tree`);
  }, 30_000);

  it("reviews in a temporary worktree and leaves the author's worktree alone", () => {
    const f = fixture(1);
    const author = path.join(f.trees, "w0");
    writeFileSync(path.join(author, "wip.txt"), "wip");
    const before = { head: git(author, "rev-parse", "HEAD"), status: git(author, "status", "--porcelain") };
    const result = runDelegate(f, ["review", "1", "w0", "x"]);
    expect(git(author, "rev-parse", "HEAD")).toBe(before.head);
    expect(git(author, "status", "--porcelain")).toBe(before.status);
    expect(git(f.main, "worktree", "list")).not.toContain("review-1.");
    // The fake reviewer wrote no review: the failure is explained on the PR.
    expect(result.status).not.toBe(0);
    expect(readFileSync(f.comments, "utf8")).toContain("Agent review did not finish");
    expect(readFileSync(f.comments, "utf8")).toContain("reviewer-output-line");
  });
});
