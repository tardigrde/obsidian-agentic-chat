#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the run and the audit. */
/**
 * A DeepSeek worker that edits one task worktree (owner decision W,
 * 2026-12-15). Called by `npm run delegate -- work|sandbox`.
 *
 *   node scripts/delegate-work.mjs work  <main> <worktree> <prompt-file> <product|tooling>
 *   node scripts/delegate-work.mjs audit <main> <worktree> <product|tooling>
 *   node scripts/delegate-work.mjs probe <main> <worktree>
 *
 * Layers, each one enough to stop the 2026-11-13 escape (a worker that made
 * git run its script):
 *  1. bubblewrap (`sandboxArgs`): only the worktree is writable; its git and
 *     package files, home, the main checkout and the other worktrees are not.
 *  2. OpenCode permissions (`delegatePermissions` mode work): no web, no
 *     commit or push, no edit of protected paths.
 *  3. No real key: the model key stays in this process and a loopback proxy
 *     (`key-proxy.mjs`); the worker gets a one-run token and a fresh, empty
 *     OpenCode data folder (no other sessions, no other providers).
 *  4. The audit after the run flags a new or changed file that could run code
 *     outside the sandbox. The lead reads the diff before it runs anything there.
 * The network stays open (the model needs it), so a worker can send out what
 * it can read: the worktree, which is public code.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { agentEnv } from "./agent-review.mjs";
import { delegatePermissions, gitGuardEnv, protectedPaths, SANDBOX_CONTROLS, SANDBOX_PROBES, sandboxArgs } from "./delegate-config.mjs";
import { createKeyProxy } from "./key-proxy.mjs";

const OPENCODE_DIR = path.join(os.homedir(), ".opencode");

/** Paths that run code outside the sandbox when they appear anywhere in the tree. */
const DANGER_NAMES = new Set([".git", ".gitmodules", ".gitattributes", ".npmrc", ".envrc", "mise.toml", ".mise.toml", ".tool-versions", "package.json", "package-lock.json"]);

/**
 * Changed, new and ignored files of the worktree that need the lead's eye
 * before anything runs there: protected paths and files that configure git,
 * npm, mise or direnv. Also checks that node_modules is still the link to the
 * main checkout's node_modules.
 * @returns {{ changed: string[], flagged: string[] }}
 */
export function auditWorktree({ main, dir, scope }) {
  const out = execFileSync("git", ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all"], { // NOSONAR:S4036 -- git from PATH, a developer tool.
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...gitGuardEnv() },
  });
  const entries = out.split("\0").filter(Boolean);
  const changed = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    changed.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") index += 1; // the next field is the old name
  }
  const guarded = protectedPaths(scope);
  const isGuarded = (file) => guarded.some((root) => file === root || file.startsWith(`${root}/`));
  const flagged = changed.filter((file) => file !== "node_modules" && (isGuarded(file) || file.split("/").some((part) => DANGER_NAMES.has(part))));
  const link = path.join(dir, "node_modules");
  const linkOk = existsSync(link) && lstatSync(link).isSymbolicLink() && realpathSync(link) === realpathSync(path.join(main, "node_modules"));
  if (!linkOk) flagged.push("node_modules (no longer the link to the main checkout)");
  return { changed, flagged };
}

/** Bubblewrap cannot mount on a symlink (CLAUDE.md links to AGENTS.md); the audit covers those. */
function mountable(dir, scope) {
  return protectedPaths(scope).filter((relative) => !existsSync(path.join(dir, relative)) || !lstatSync(path.join(dir, relative)).isSymbolicLink());
}

function layout(main, dir) {
  const nodeDir = path.dirname(path.dirname(process.execPath));
  return { main, dir, home: os.homedir(), nodeDir, toolDirs: [OPENCODE_DIR], nodeModules: realpathSync(path.join(main, "node_modules")) };
}

/** Runs each control (must pass) and probe (must fail) in a test sandbox. @returns {number} escapes + broken controls */
export function probe(main, dir) {
  const base = { ...layout(main, dir), protect: mountable(dir, "product"), network: false, env: { PROBE_HOME: os.homedir(), PROBE_MAIN: main, PROBE_TREES: `${main}-worktrees` } };
  const run = (command) => spawnSync("bwrap", sandboxArgs(base, ["bash", "-c", command]), { encoding: "utf8", timeout: 60_000 }).status; // NOSONAR:S4036 -- bwrap from PATH, a developer tool.
  let bad = 0;
  for (const control of SANDBOX_CONTROLS) {
    const ok = run(control.command) === 0;
    if (!ok) bad += 1;
    console.log(`${ok ? "ok     " : "BROKEN "} control: ${control.name}`);
  }
  const hostPath = (host) => host.replace(/^~/, os.homedir()).replace("<main>-worktrees", `${main}-worktrees`).replace("<main>", main).replace("<worktree>", dir);
  for (const check of SANDBOX_PROBES) {
    if (check.host !== "network" && !existsSync(hostPath(check.host))) {
      console.log(`skipped probe:   ${check.name} (${hostPath(check.host)} does not exist here, so the probe proves nothing)`);
      continue;
    }
    const blocked = run(check.command) !== 0;
    if (!blocked) bad += 1;
    console.log(`${blocked ? "blocked" : "ESCAPED"} probe:   ${check.name}`);
  }
  for (const leftover of [path.join(main, ".sandbox-probe"), path.join(`${main}-worktrees`, ".sandbox-probe")]) {
    if (existsSync(leftover)) {
      bad += 1;
      console.log(`ESCAPED write reached the host: ${leftover}`);
    }
  }
  return bad;
}

async function work(main, dir, promptFile, scope) {
  const key = process.env.OPENCODE_GO_API_KEY;
  if (!key) throw new Error("set OPENCODE_GO_API_KEY (or put it in the main checkout's .env)");
  delete process.env.OPENCODE_GO_API_KEY;
  const token = randomBytes(24).toString("hex");
  const proxy = createKeyProxy({ key, token });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "delegate-data-"));
  const base = layout(main, dir);
  const permissions = delegatePermissions({ mode: "work", main, edit: "*", scope });
  const env = agentEnv({ home: base.home, pathEnv: "", port: proxy.address().port, token, permissions });
  delete env.PATH;
  delete env.CI;
  const model = process.env.DELEGATE_MODEL || "opencode-go/deepseek-v4.1-flash";
  const command = ["opencode", "run", "--standalone", "--archived", "--title", `work ${path.basename(dir)}`, "--model", model];
  const args = sandboxArgs({ ...base, dataDir, network: true, protect: mountable(dir, scope), env }, command);
  const timeout = Number(process.env.DELEGATE_TIMEOUT_SECONDS || 3600) * 1000;
  const status = await new Promise((resolve) => {
    const child = spawn("bwrap", args, { stdio: [openSync(promptFile, "r"), "inherit", "inherit"] }); // NOSONAR:S4036 -- bwrap from PATH, a developer tool.
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve(code ?? (signal ? 124 : 1));
    });
  });
  proxy.close();
  rmSync(dataDir, { recursive: true, force: true });
  return status;
}

function report({ changed, flagged }) {
  console.log(`\ndelegate work: ${changed.length} changed, new or ignored path(s) in the worktree`);
  if (flagged.length === 0) return 0;
  console.log("delegate work: STOP. Read these before you run anything in this worktree:");
  for (const file of flagged) console.log(`  ${file}`);
  return 3;
}

async function main(argv) {
  const [command, main, dir, ...rest] = argv;
  if (!main || !dir) throw new Error("usage: delegate-work.mjs work|audit|probe <main> <worktree> ...");
  if (command === "probe") return probe(main, dir) === 0 ? 0 : 1;
  if (command === "audit") return report(auditWorktree({ main, dir, scope: rest[0] || "product" }));
  if (command === "work") {
    const [promptFile, scope = "product"] = rest;
    protectedPaths(scope); // validates the scope before the run
    const status = await work(main, dir, promptFile, scope);
    const audit = report(auditWorktree({ main, dir, scope }));
    return audit || status;
  }
  throw new Error(`unknown command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(`delegate work: ${error instanceof Error ? error.message : "failed"}`);
    process.exit(1);
  }
}
