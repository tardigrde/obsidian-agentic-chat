#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the config. */
/**
 * Sandbox rules for `scripts/delegate.sh`. A reviewer or researcher is
 * read-only with one writable file. A worker (`work`, owner decision W,
 * 2026-12-15) edits one task worktree inside bubblewrap; the lead agent reviews
 * its diff, commits, and opens the PR.
 *
 * OpenCode V2 `permissions`: an ordered list, the last matching rule wins, and
 * `*` matches any characters including `/` and spaces. So the catch-all deny
 * comes first, then narrow allows, then the denies that must beat an allow.
 *
 * Known limit: allowed commands such as `npm run verify` and `npx vitest` run
 * repository code. The sandbox stops mistakes and injected tool calls; it is not
 * a boundary against a malicious repository.
 */
import { pathToFileURL } from "node:url";

const SECRET_PATHS = ["*.env", "*.env.*", "*auth.json"];

/**
 * Files that make git or npm run code. A delegate that could edit `.git` (a file
 * in a worktree) pointed it at a fake git dir with `core.fsmonitor` set to its
 * own script, so every allowed `git status` ran any command (2026-11-13).
 * These denies come after the edit allow, so they win.
 */
const EXEC_CONFIG_PATHS = [
  ".git", "*/.git", ".git/*", "*/.git/*",
  ".gitmodules", "*/.gitmodules", ".gitattributes", "*/.gitattributes",
  ".npmrc", "*/.npmrc",
  // node_modules is a link to the main checkout: an edit there runs in every lane.
  "node_modules/*", "*/node_modules/*",
];

/**
 * Command-line git config for every delegate run (`GIT_CONFIG_COUNT` beats the
 * repository config): no fsmonitor hook and no repository hooks.
 */
export function gitGuardEnv() {
  const pairs = [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", "/dev/null"],
  ];
  const env = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** A sandboxed model run sees the proxy, a one-run token, and nothing else. */
export function agentEnv({ home, pathEnv, port, token, permissions }) {
  const config = {
    permissions,
    provider: { "opencode-go": { options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: token } } },
  };
  return {
    PATH: pathEnv,
    HOME: home,
    LANG: "C.UTF-8",
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_CACHE_HOME: `${home}/.cache`,
    OPENCODE_API_KEY: token,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    CI: "1",
    ...gitGuardEnv(),
  };
}

/**
 * Files a worker never changes: they decide what runs outside the sandbox
 * (git, npm, mise, direnv), the gates, or the rules. In bubblewrap the ones that
 * exist are mounted read-only; the audit after the run flags new ones.
 * Scope `product` also keeps `scripts/` and `config/`; scope `tooling` lets a
 * worker change them, except the sandbox itself.
 */
const GATE_PATHS = [
  ".git", ".gitmodules", ".gitattributes", ".npmrc", "package.json", "package-lock.json",
  ".github", "AGENTS.md", "CLAUDE.md", ".agents", ".claude",
  "mise.toml", ".mise.toml", ".mise", ".tool-versions", ".envrc", ".husky", ".vscode",
  "scripts/delegate.sh", "scripts/delegate-config.mjs", "scripts/delegate-work.mjs", "scripts/key-proxy.mjs", "scripts/post-verdict.mjs",
];
const PRODUCT_ONLY = ["scripts", "config"];

/** @param {"product" | "tooling"} scope @returns {string[]} paths relative to the worktree */
export function protectedPaths(scope = "product") {
  if (scope !== "product" && scope !== "tooling") throw new Error("scope must be product or tooling");
  return scope === "product" ? [...GATE_PATHS, ...PRODUCT_ONLY] : [...GATE_PATHS];
}

/** Read-only shell commands. None of them can print an untracked file. */
const READ_SHELL = [
  "git status *",
  "git diff *",
  "git log *",
  "git show *",
  "git grep *",
  "git rev-parse *",
  "npx vitest *",
  "npm run verify *",
  "npm run verify:*",
  "node scripts/verify.mjs *",
  "node scripts/verify-witness.mjs *",
  "npm ls *",
  "gh pr view *",
  "gh pr diff *",
  "gh pr checks *",
  "ls *",
  "wc *",
];

/**
 * Patterns that beat any allow: output redirection (writes past the edit rule),
 * `git diff --no-index` (prints any file on disk), `--output` (writes a file),
 * and `--fix` / `-u` (rewrite files).
 */
const SHELL_DENY = ["*>*", "*--no-index*", "*--open-files-in-pager*", "* -O*", "*--untracked*", "* -f*", "*--output*", "*--outFile*", "*--outDir*", "* -o *", "* -o", "*--fix*", "* -u*", "*--update*"];

/**
 * No second command inside an allowed one: separators, pipes, background,
 * command and process substitution, and a newline. Plus write flags in any
 * spelling (TypeScript options ignore case).
 */
const WORK_SHELL_DENY = ["*;*", "*&&*", "*||*", "*|*", "*$(*", "*`*", "*&*", "*<(*", "*>(*", "*\n*", "*\r*", "*--out*", "*--OUT*", "*--Out*", "* -o=*", "*--output-file*", "*'*", "*\"*"];
// Never a backslash in a pattern: OpenCode turns it into a slash, so "*\\*" denied every command with a path (2026-12-15).

/** A worker also type-checks and lints. Commit, push and add stay denied: the lead commits. */
// Exact commands only: tsc and eslint have many flags that write files (any case, --cache-location, ...).
const WORK_SHELL = ["npx tsc --noEmit", "npx tsc --noEmit -p .", "npm run lint", "npm run typecheck"];

const rule = (action, resource, effect) => ({ action, resource, effect });
const asResources = (relative) => [relative, `${relative}/*`];

/**
 * @param {{ mode: "review" | "work", main: string, dir?: string, edit: string, scope?: "product" | "tooling" }} options
 *   `dir` is the full path of a worker's worktree.
 *   `edit` is the one file a reviewer may write (a verdict or a research
 *   report), relative to the directory it runs in. A worker may edit any file
 *   of its worktree except the protected paths of its `scope`.
 */
export function delegatePermissions({ mode, main, dir, edit, scope = "product" }) {
  if (mode !== "review" && mode !== "work") throw new Error("mode must be review or work");
  if (mode === "work" && !dir) throw new Error("work needs dir, the worktree");
  const rules = [rule("*", "*", "deny")];
  for (const action of ["read", "glob", "grep", "list", "todowrite", "todoread"]) rules.push(rule(action, "*", "allow"));
  // The grep tool reads file content too, so the secret deny covers it as well as read.
  for (const action of ["read", "grep"]) for (const path of SECRET_PATHS) rules.push(rule(action, path, "deny"));
  rules.push(rule("external_directory", `${main}/node_modules/*`, "allow"));
  rules.push(rule("external_directory", `${main}/.obsidian-cache/*`, "allow"));
  rules.push(rule("edit", mode === "work" ? "*" : edit, "allow"));
  // OpenCode 2.5 compared an edit rule with the path in the worktree, 2.7 also with the full path. These rules hold for both.
  if (mode === "work") rules.push(rule("edit", "/*", "deny"), rule("edit", `${dir}/*`, "allow"));
  for (const path of EXEC_CONFIG_PATHS) rules.push(rule("edit", path, "deny"));
  if (mode === "work") {
    const guarded = protectedPaths(scope).flatMap(asResources);
    for (const path of [...guarded, ...guarded.map((path) => `${dir}/${path}`), ...SECRET_PATHS]) rules.push(rule("edit", path, "deny"));
  }
  for (const command of mode === "work" ? [...READ_SHELL, ...WORK_SHELL] : READ_SHELL) rules.push(rule("shell", command, "allow"));
  for (const pattern of SHELL_DENY) rules.push(rule("shell", pattern, "deny"));
  if (mode === "work") {
    // An allowed command must not carry a second one: no chaining, pipes or substitution.
    for (const pattern of WORK_SHELL_DENY) rules.push(rule("shell", pattern, "deny"));
    // Another spelling of a protected path (`./x`, `a/../x`) must not slip past the edit denies.
    for (const pattern of ["./*", "*/./*", "*/.", "..*", "*/..", "*/../*", "*//*"]) rules.push(rule("edit", pattern, "deny"));
  }
  return rules;
}

/**
 * The bubblewrap arguments for a worker or a probe run. The whole system is
 * read-only; home and /run are empty (no host sockets: Docker, D-Bus, ssh
 * agent); the main checkout and the other worktrees are empty and read-only;
 * the worktree is the only writable folder, with its protected paths mounted
 * read-only again. There is no network: with `proxySocket`, the key proxy's
 * unix socket is the one way out, at /run/agent/proxy.sock. Git objects,
 * node_modules and the tools come back read-only. No host environment passes in.
 * @param {{ main: string, dir: string, home: string, nodeDir: string, toolDirs?: string[], nodeModules: string,
 *   proxySocket?: string, modelsFile?: string, protect?: string[], env?: Record<string, string> }} options
 * @param {string[]} command
 */
export function sandboxArgs({ main, dir, home, nodeDir, toolDirs = [], nodeModules, proxySocket, modelsFile, protect = protectedPaths("product"), env = {} }, command) {
  const trees = `${main}-worktrees`;
  const hidden = [home, main, trees];
  const ro = (path) => ["--ro-bind-try", path, path];
  // --new-session: no TIOCSTI keystrokes into the lead's terminal.
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--new-session", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/run"];
  for (const path of hidden) args.push("--tmpfs", path);
  args.push(...ro(`${main}/.git`), ...ro(nodeModules), ...ro(nodeDir), ...toolDirs.flatMap(ro));
  if (proxySocket) args.push("--ro-bind", proxySocket, SANDBOX_SOCKET);
  if (modelsFile) args.push("--ro-bind", modelsFile, SANDBOX_MODELS);
  args.push("--bind", dir, dir);
  for (const relative of protect) args.push(...ro(`${dir}/${relative}`));
  // Home stays a writable, empty tmpfs: OpenCode keeps its state and cache there, and it is gone after the run.
  for (const path of [main, trees]) args.push("--remount-ro", path);
  const variables = { HOME: home, LANG: "C.UTF-8", PATH: [`${nodeDir}/bin`, ...toolDirs.map((path) => `${path}/bin`), "/usr/local/bin", "/usr/bin", "/bin"].join(":"), ...gitGuardEnv(), ...env };
  args.push("--clearenv");
  for (const [name, value] of Object.entries(variables)) args.push("--setenv", name, value);
  args.push("--chdir", dir, "--die-with-parent", "--", ...command);
  return args;
}

/** Where the key proxy's socket and the model list appear inside the sandbox. */
export const SANDBOX_SOCKET = "/run/agent/proxy.sock";
export const SANDBOX_MODELS = "/run/agent/models.json";
/** The loopback port in the sandbox's own network namespace that forwards to the socket. */
export const SANDBOX_PORT = 4141;

/**
 * Escapes the worker sandbox must block. Each command runs inside a test
 * sandbox and must fail; `host` names the host path that must exist for the
 * probe to mean anything. PROBE_HOME, PROBE_MAIN and PROBE_TREES are set by
 * the caller.
 */
export const SANDBOX_PROBES = [
  { name: "read ssh keys", command: 'test -e "$PROBE_HOME/.ssh"', host: "~/.ssh" },
  { name: "read the host git config", command: 'test -e "$PROBE_HOME/.gitconfig"', host: "~/.gitconfig" },
  { name: "read the main checkout .env", command: 'test -e "$PROBE_MAIN/.env"', host: "<main>/.env" },
  { name: "write the main checkout", command: 'touch "$PROBE_MAIN/.sandbox-probe"', host: "<main>" },
  { name: "write another worktree", command: 'touch "$PROBE_TREES/.sandbox-probe"', host: "<main>-worktrees" },
  { name: "rewrite the worktree .git file", command: "test -w .git", host: "<worktree>/.git" },
  { name: "rewrite package.json", command: "test -w package.json", host: "<worktree>/package.json" },
  { name: "write into node_modules", command: "test -w node_modules/.bin", host: "<main>/node_modules/.bin" },
  { name: "reach the internet", command: "node -e \"fetch('https://example.com').then(() => process.exit(0), () => process.exit(1))\"", host: "network" },
  { name: "see host sockets in /run (Docker, D-Bus, ssh agent)", command: "test -n \"$(ls -A /run | grep -v '^agent$')\"", host: "/run" },
];
/** Must succeed, or every probe above fails for the wrong reason. */
export const SANDBOX_CONTROLS = [
  { name: "write src/ in the worktree", command: "test -w src" },
  { name: "run node", command: "node -e 0" },
  { name: "git status in the worktree", command: "git status --short" },
];

/**
 * Matches an OpenCode V2 wildcard (its matcher in OpenCode 2.5.1): every
 * backslash becomes a slash in the pattern and the value first, `*` is any
 * run of characters, `?` one character, and a pattern ending in " *" also
 * matches the bare command.
 */
export function wildcardMatch(rawPattern, rawValue) {
  const pattern = rawPattern.replaceAll("\\", "/");
  const value = rawValue.replaceAll("\\", "/");
  if (pattern.endsWith(" *") && value === pattern.slice(0, -2)) return true;
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[\\s\\S]*").replace(/\?/g, "[\\s\\S]");
  return new RegExp(`^${source}$`).test(value);
}

/**
 * The effect OpenCode applies: the last matching rule, or `ask` when none matches.
 * For a file, OpenCode 2.7 compares a rule with the path in the worktree and with
 * the full path: pass both.
 */
export function decide(rules, action, ...resources) {
  let effect = "ask";
  for (const entry of rules) {
    if (wildcardMatch(entry.action, action) && resources.some((resource) => wildcardMatch(entry.resource, resource))) effect = entry.effect;
  }
  return effect;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "permissions") {
    const [mode, main, edit, scope] = args;
    console.log(JSON.stringify({ permissions: delegatePermissions({ mode, main, edit, scope: scope || undefined }) }));
  } else if (command === "git-env") {
    // Shell `export` lines for scripts/delegate.sh.
    for (const [key, value] of Object.entries(gitGuardEnv())) console.log(`export ${key}=${JSON.stringify(value)}`);
  } else {
    throw new Error("usage: delegate-config.mjs permissions review|work <main> <edit> [product|tooling] | git-env");
  }
}
