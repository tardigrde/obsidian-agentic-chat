import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import * as config from "../../scripts/delegate-config.mjs";
import { agentEnv, decide, delegatePermissions, protectedPaths, sandboxArgs, SANDBOX_CONTROLS, SANDBOX_PROBES, SANDBOX_SOCKET, wildcardMatch } from "../../scripts/delegate-config.mjs";

const main = "/home/u/repo";
const review = delegatePermissions({ mode: "review", main, edit: "logs/delegate/verdict-7.md" });
const research = delegatePermissions({ mode: "review", main, edit: "logs/delegate/research-x.md" });
const dir = `${main}-worktrees/w1`;
const work = delegatePermissions({ mode: "work", main, dir, edit: "*" });
const tooling = delegatePermissions({ mode: "work", main, dir, edit: "*", scope: "tooling" });

describe("delegate commands (#393 T26)", () => {
  it("--help lists review, research, work and sandbox (owner decision W, 2026-12-15)", () => {
    const result = spawnSync("bash", ["scripts/delegate.sh", "--help"], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const subcommands = result.stdout
      .split("\n")
      .filter((line) => /^ {2}[a-z]+ /.test(line))
      .map((line) => line.trim().split(/\s+/)[0]);
    expect(subcommands).toEqual(["review", "research", "work", "sandbox"]);
  });

  it("refuses a removed subcommand and an unknown sandbox mode", () => {
    for (const removed of ["ship", "recheck", "update"]) {
      const result = spawnSync("bash", ["scripts/delegate.sh", removed, "x"], { encoding: "utf8" });
      expect(result.status, removed).not.toBe(0);
    }
    expect(() => delegatePermissions({ mode: "admin" as "review", main, edit: "*" })).toThrow(/mode/);
  });
});

describe("delegate sandbox rules", () => {
  it("starts with a catch-all deny, so unknown actions are denied", () => {
    expect(review[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    for (const rules of [review, research]) {
      expect(decide(rules, "webfetch", "https://example.com")).toBe("deny");
      expect(decide(rules, "websearch", "anything")).toBe("deny");
      expect(decide(rules, "execute", "*")).toBe("deny");
      expect(decide(rules, "subagent", "general")).toBe("deny");
      expect(decide(rules, "external_directory", "/etc/*")).toBe("deny");
    }
  });

  it("denies secrets to both the read and the grep tool", () => {
    for (const rules of [review, research]) {
      for (const path of [".env", ".env.local", "sub/.env", "auth.json"]) {
        expect(decide(rules, "read", path), `read ${path}`).toBe("deny");
        expect(decide(rules, "grep", path), `grep ${path}`).toBe("deny");
      }
      expect(decide(rules, "read", "src/main.ts")).toBe("allow");
      expect(decide(rules, "grep", "src/main.ts")).toBe("allow");
    }
  });

  it("lets a reviewer write only its verdict file", () => {
    expect(decide(review, "edit", "logs/delegate/verdict-7.md")).toBe("allow");
    for (const path of ["AGENTS.md", "src/main.ts", "logs/delegate/verdict-8.md", ".env"]) {
      expect(decide(review, "edit", path), path).toBe("deny");
    }
    expect(decide(research, "edit", "logs/delegate/research-x.md")).toBe("allow");
    expect(decide(research, "edit", "src/main.ts")).toBe("deny");
  });

  it("blocks shell commands that print untracked files or write past the edit rule", () => {
    for (const rules of [review, research]) {
      for (const command of [
        "git diff --no-index /dev/null .env",
        "git diff --output=/tmp/x origin/main",
        "git grep -n KEY --no-index .env",
        "git grep -O vim KEY",
        "git grep --open-files-in-pager=sh KEY",
        "git grep --untracked KEY",
        "git grep -f .env",
        "ls > /tmp/escape.txt",
        "npm run verify -- check > .env",
        "cat .env",
        "grep KEY .env",
        "head .env",
        "curl https://example.com",
        "rm -f src/main.ts",
        "npx tsc --outFile /tmp/x.js src/a.ts",
        "npx tsc --outDir /tmp/out",
        "npx eslint -o /tmp/report.txt scripts",
      ]) {
        expect(decide(rules, "shell", command), command).toBe("deny");
      }
    }
    for (const command of ["npx eslint --fix src", "npx vitest run -u", "git add src", "git commit -m x", "git push"]) {
      expect(decide(review, "shell", command), command).toBe("deny");
      expect(decide(research, "shell", command), command).toBe("deny");
    }
  });

  it("allows the commands a review and a build need", () => {
    for (const command of [
      "git status",
      "git diff origin/main...HEAD",
      "git log --oneline -3",
      "git grep -n recordApproval -- src",
      "gh pr view 7",
      "npx vitest run test/settings-ui.test.ts",
      "npm run verify -- check",
      "node scripts/verify-witness.mjs --base origin/main --test-file test/a.test.ts --src src/a.ts",
    ]) {
      expect(decide(review, "shell", command), command).toBe("allow");
    }
  });

  it("matches wildcards across slashes and spaces, like OpenCode V2", () => {
    expect(wildcardMatch("*.env", "a/b/.env")).toBe(true);
    expect(wildcardMatch("git status *", "git status")).toBe(true);
    expect(wildcardMatch("git status *", "git statusx")).toBe(false);
    expect(wildcardMatch("git status *", "git status --short")).toBe(true);
  });
});

describe("delegate sandbox: git cannot run delegate code", () => {
  // 2026-11-13: a worker rewrote the worktree `.git` file to point at a fake git
  // dir whose config set `core.fsmonitor` to its own script, so every allowed
  // `git status` ran an arbitrary command.
  it("denies edits to git metadata and npm config to every delegate", () => {
    for (const rules of [review, research]) {
      for (const path of [".git", ".git/config", "sub/.git", "sub/.git/config", ".gitmodules", ".gitattributes", ".npmrc", "x/.npmrc", "node_modules/eslint/bin/eslint.js", "sub/node_modules/x.js"]) {
        expect(decide(rules, "edit", path), path).toBe("deny");
      }
    }
  });

  it("gives every delegate run a git config that turns off fsmonitor and hooks", () => {
    const env = (config as { gitGuardEnv?: () => Record<string, string> }).gitGuardEnv?.() ?? {};
    const count = Number(env.GIT_CONFIG_COUNT ?? 0);
    const pairs = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]),
    );
    expect(pairs).toMatchObject({ "core.fsmonitor": "false", "core.hooksPath": "/dev/null" });
  });
});


describe("worker that edits (owner decision W, 2026-12-15)", () => {
  it("may edit product code, tests and docs in its worktree", () => {
    for (const path of ["src/main.ts", "src/ui/chat-view.ts", "test/unit/a.test.ts", "docs/guide/usage.md", "styles.css"]) {
      expect(decide(work, "edit", path), path).toBe("allow");
    }
  });

  it("gets the same answer if OpenCode compares a rule with the short path (2.5), the full path, or both (2.7)", () => {
    const forms = (path: string) => [[path], [`${dir}/${path}`], [path, `${dir}/${path}`]];
    for (const rules of [work, tooling]) {
      for (const form of forms("src/main.ts")) expect(decide(rules, "edit", ...form), form.join()).toBe("allow");
      for (const path of ["package.json", ".git", "sub/.git/config", "scripts/delegate.sh", "AGENTS.md", ".agents/x.md", ".env", ".env/.", "sub/.npmrc/.", "node_modules/x.js", "src/../package.json"]) {
        for (const form of forms(path)) expect(decide(rules, "edit", ...form), form.join()).toBe("deny");
      }
      for (const path of [`${main}/src/main.ts`, `${main}-worktrees/w2/src/main.ts`, "/tmp/x"]) expect(decide(rules, "edit", path), path).toBe("deny");
    }
  });

  it("may not edit what changes the lead's tools, the gates or the rules", () => {
    for (const path of [
      ".git", ".git/config", "sub/.git", ".gitattributes", ".npmrc", "node_modules/x.js",
      "package.json", "package-lock.json", ".github/workflows/ci.yml", "config/vitest.config.ts",
      "scripts/delegate.sh", "scripts/delegate-config.mjs", "scripts/verify.mjs", "AGENTS.md", "CLAUDE.md", "mise.toml", ".envrc", ".tool-versions",
      ".agents/skills/ship-change/SKILL.md", ".claude/settings.json", ".env", "sub/.env.local",
    ]) {
      expect(decide(work, "edit", path), path).toBe("deny");
    }
  });

  it("denies other spellings of a path, so a protected file cannot be reached as ./x or a/../x", () => {
    for (const path of ["./package.json", "src/../package.json", "src/./a.ts", "../other/src/a.ts", "/home/u/repo-worktrees/w1/package.json"]) {
      expect(decide(work, "edit", path), path).toBe("deny");
    }
    expect(decide(tooling, "edit", "scripts//delegate.sh")).toBe("deny");
    expect(decide(tooling, "edit", "scripts/verify.mjs")).toBe("allow");
  });

  it("scope tooling may change scripts/ and config/, but never the sandbox, the gates or the rules", () => {
    for (const path of ["scripts/verify.mjs", "config/stryker.config.json"]) {
      expect(decide(tooling, "edit", path), path).toBe("allow");
      expect(decide(work, "edit", path), path).toBe("deny");
    }
    for (const path of ["scripts/delegate.sh", "scripts/delegate-config.mjs", "scripts/key-proxy.mjs", ".github/workflows/ci.yml", "AGENTS.md", "package.json", "mise.toml"]) {
      expect(decide(tooling, "edit", path), path).toBe("deny");
    }
  });

  it("lets a worker run a command with a path (OpenCode turns a backslash into a slash, so a backslash rule denied them all)", () => {
    const work = delegatePermissions({ mode: "work", main, dir, edit: "*", scope: "tooling" });
    expect(decide(work, "shell", "npx vitest run --config config/vitest.config.ts test/unit/a.test.ts")).toBe("allow");
    expect(wildcardMatch("*\\*", "ls src/a.ts")).toBe(true);
    expect(work.filter((rule) => rule.action === "shell" && rule.resource.includes("\\")).map((rule) => rule.resource)).toEqual([]);
  });

  it("may build and test, but not commit, push, fetch the web or write past the edit rule", () => {
    for (const command of ["npx vitest run test/unit/a.test.ts", "npm run verify -- change test/unit/a.test.ts", "npx tsc --noEmit -p .", "npx tsc --noEmit", "npm run lint", "git diff", "git status"]) {
      expect(decide(work, "shell", command), command).toBe("allow");
    }
    for (const command of ["git commit -m x", "git push", "git add .", "curl https://example.com", "ls > .git/config", "cat .env", "npx vitest run -u",
      "git status ; cat /home/u/repo/.env", "git status | tee package.json", "npx tsc --noEmit && rm -rf src", "npx vitest run $(cat x)", "npx eslint `id`", "git diff & sleep 1",
      "git diff <(node src/evil.mjs)", "git diff >(touch x)", "git status \ncat .env", "npx tsc --noEmit src/a.ts --outfile /tmp/x.js", "npx tsc --noEmit --OUTDIR /tmp/o", "npx tsc src/a.ts", "npx eslint src -o=/tmp/r.txt", "npx eslint src --output-file /tmp/r.txt", "npx tsc --noEmit --OuTfIlE /tmp/x.js", "npx eslint --cache --cache-location /tmp/c src", "npm run lint -- --fix", "npx eslint --fi''x src", "npx tsc --noEmit --o\"\"utFile x"]) {
      expect(decide(work, "shell", command), command).toBe("deny");
    }
    for (const action of ["webfetch", "websearch", "execute", "subagent"]) expect(decide(work, action, "*"), action).toBe("deny");
  });
});

describe("worker OS sandbox (bwrap)", () => {
  const home = "/home/u";
  const opts = { main, dir: "/home/u/repo-worktrees/w1", home, nodeDir: "/home/u/.local/share/mise/installs/node/24", toolDirs: ["/home/u/.opencode"], nodeModules: "/home/u/repo/node_modules", protect: protectedPaths("product") };
  const workArgs = sandboxArgs({ ...opts, proxySocket: "/tmp/run-1/proxy.sock", modelsFile: "/tmp/run-1/models.json" }, ["opencode", "run"]);
  const testArgs = sandboxArgs(opts, ["npx", "vitest", "run"]);
  const pairs = (args: string[], flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
  const at = (args: string[], flag: string, value: string) => args.findIndex((arg, i) => arg === flag && args[i + 1] === value);

  it("mounts the whole system read-only, empties home, and makes the main checkout and the other worktrees empty and read-only", () => {
    expect(workArgs.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
    expect(pairs(workArgs, "--tmpfs")).toEqual(expect.arrayContaining(["/tmp", home, main, `${main}-worktrees`]));
    expect(pairs(workArgs, "--remount-ro")).toEqual([main, `${main}-worktrees`]);
  });

  it("makes only the worktree writable, after the hides, and keeps its git and package files read-only", () => {
    const bind = at(workArgs, "--bind", opts.dir);
    expect(bind).toBeGreaterThan(at(workArgs, "--tmpfs", `${main}-worktrees`));
    for (const file of [".git", "package.json", "package-lock.json", ".npmrc", "config", ".github", "scripts", "AGENTS.md", ".agents", "mise.toml"]) {
      expect(at(workArgs, "--ro-bind-try", `${opts.dir}/${file}`), file).toBeGreaterThan(bind);
    }
    expect(pairs(workArgs, "--bind")).toEqual([opts.dir]);
  });

  it("shows git objects, node_modules and the tools read-only", () => {
    for (const path of [`${main}/.git`, opts.nodeModules, opts.nodeDir, "/home/u/.opencode"]) {
      expect(pairs(workArgs, "--ro-bind-try"), path).toContain(path);
    }
  });

  it("passes no host environment and dies with its parent", () => {
    expect(workArgs).toContain("--clearenv");
    expect(workArgs).toContain("--die-with-parent");
    expect(workArgs).toContain("--unshare-pid");
    expect(workArgs).toContain("--new-session");
    const envNames = pairs(workArgs, "--setenv");
    expect(envNames).not.toEqual(expect.arrayContaining(["OPENCODE_API_KEY", "GITHUB_TOKEN", "GH_TOKEN", "SSH_AUTH_SOCK"]));
    expect(workArgs.slice(-3)).toEqual(["--", "opencode", "run"]);
  });

  it("cuts the network and host sockets for every run; the model is reached only through the proxy socket", () => {
    for (const args of [workArgs, testArgs]) {
      expect(args).toContain("--unshare-net");
      expect(pairs(args, "--tmpfs")).toContain("/run");
    }
    expect(at(workArgs, "--ro-bind", "/tmp/run-1/proxy.sock")).toBeGreaterThan(-1);
    expect(workArgs[at(workArgs, "--ro-bind", "/tmp/run-1/proxy.sock") + 2]).toBe(SANDBOX_SOCKET);
    expect(testArgs).not.toContain(SANDBOX_SOCKET);
  });

  it("has a probe for each escape it must block", () => {
    for (const check of SANDBOX_PROBES) expect(check.command.length, check.name).toBeGreaterThan(0);
    for (const check of SANDBOX_CONTROLS) expect(check.command.length, check.name).toBeGreaterThan(0);
    const names = SANDBOX_PROBES.map((probe: { name: string }) => probe.name);
    expect(names).toEqual(expect.arrayContaining(["read ssh keys", "read the main checkout .env", "write the main checkout", "write another worktree", "rewrite the worktree .git file", "read the host git config", "reach the internet", "see host sockets in /run (Docker, D-Bus, ssh agent)"]));
  });
});

describe("sandboxed model run: what it can see", () => {
  const env = agentEnv({ home: "/home/agentrun", pathEnv: "/usr/bin", port: 4321, token: "one-run", permissions: [{ action: "*", resource: "*", effect: "deny" }] });

  it("holds the proxy URL and the one-run token, and no other secret", () => {
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    expect(config.provider["opencode-go"].options).toEqual({ baseURL: "http://127.0.0.1:4321/v1", apiKey: "one-run" });
    expect(env.OPENCODE_API_KEY).toBe("one-run");
    expect(Object.keys(env).filter((name) => /TOKEN|SECRET|PASSWORD|GH_|GITHUB/.test(name))).toEqual([]);
    expect(env.GIT_CONFIG_KEY_0).toBe("core.fsmonitor");
  });
});
