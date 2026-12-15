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
 *     package files, home, /run, the main checkout and the other worktrees are
 *     not. No network: the model is reached through the key proxy's unix socket.
 *  2. OpenCode permissions (`delegatePermissions` mode work): no web, no
 *     commit or push, no edit of protected paths.
 *  3. No real key: the model key stays in this process and a loopback proxy
 *     (`key-proxy.mjs`); the worker gets a one-run token and a fresh, empty
 *     OpenCode data folder (no other sessions, no other providers).
 *  4. The audit after the run flags a new or changed file that could run code
 *     outside the sandbox. The lead reads the diff before it runs anything there.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { agentEnv } from "./agent-review.mjs";
import { delegatePermissions, gitGuardEnv, protectedPaths, SANDBOX_CONTROLS, SANDBOX_MODELS, SANDBOX_PORT, SANDBOX_PROBES, SANDBOX_SOCKET, sandboxArgs } from "./delegate-config.mjs";
import { createKeyProxy } from "./key-proxy.mjs";

const OPENCODE_DIR = path.join(os.homedir(), ".opencode");

/**
 * Names that configure a tool (git, npm, mise, direnv, OpenCode, editors, MCP)
 * and so can run code on the host later, wherever they appear in the tree.
 */
const DANGER_NAMES = new Set([
  ".git", ".gitmodules", ".gitattributes", ".gitignore", ".npmrc", ".yarnrc", ".yarnrc.yml", ".envrc", "package.json", "package-lock.json",
  "mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml", ".mise", ".tool-versions",
  ".opencode", "opencode.json", "opencode.jsonc", ".mcp.json", ".vscode", ".idea", ".devcontainer", ".husky", ".claude", ".agents", "node_modules",
]);
/** Links from `npm run worktree:new` (scripts/worktree.mjs) to the main checkout. */
const WORKTREE_LINKS = ["node_modules", ".obsidian-cache", ".env", ".env.local"];
/** Any hidden file or folder (`.vitepress`, `.obsidian`, `.opencode`, ...) is tool config until the lead says otherwise. */
const isDangerName = (part) => DANGER_NAMES.has(part) || part.startsWith(".") || part.endsWith(".code-workspace");

/**
 * Entries git never lists: FIFOs, sockets and devices (a FIFO in src/ blocks the
 * lead's next typecheck), and links git hides. Walks the whole worktree except
 * .git and the root node_modules link.
 */
export function specialFiles(dir, seen = new Set()) {
  const found = [];
  const walk = (relative) => {
    const full = path.join(dir, relative);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      // git hides a link to a tracked folder; the root links to main are checked elsewhere.
      if (!WORKTREE_LINKS.includes(relative) && !seen.has(relative)) found.push(`${relative} (a new link that git does not show)`);
      return;
    }
    if (stat.isDirectory()) {
      if (relative === ".git" || relative === "node_modules") return;
      let names;
      try {
        names = readdirSync(full);
      } catch {
        found.push(`${relative}/ (a folder the audit cannot read)`);
        return;
      }
      for (const name of names) walk(path.join(relative, name));
    } else if (!stat.isFile()) found.push(`${relative} (a FIFO, socket or device; git does not show it)`);
  };
  for (const name of readdirSync(dir)) walk(name);
  return found;
}

/**
 * Where a worker may change files; anything else stops the run for the lead.
 * An allowlist, because a list of bad names always misses one (the security
 * review of #679 found `.opencode/` plugins and root tool configs).
 */
const ALLOWED_ROOTS = { product: ["src/", "test/", "docs/", "styles.css"], tooling: ["src/", "test/", "docs/", "styles.css", "scripts/", "config/"] };
/** `.env` files feed later commands their environment (NODE_OPTIONS, keys). */
const isEnvFile = (part) => part === ".env" || part.startsWith(".env.");

/** Where a path in the worktree really points, or null when it does not exist. */
function resolved(file) {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

/**
 * Changed, new and ignored files of the worktree that need the lead's eye
 * before anything runs there: protected paths and files that configure git,
 * npm, mise or direnv. Also checks that node_modules is still the link to the
 * main checkout's node_modules.
 * @returns {{ changed: string[], flagged: string[] }}
 */
export function auditWorktree({ main: mainPath, dir, scope }) {
  const main = path.resolve(mainPath);
  // The worktree's .git and config stay read-only in the sandbox; the guard and the timeout are defense in depth.
  const env = { ...process.env, ...gitGuardEnv() };
  // An inherited GIT_CONFIG_PARAMETERS or GIT_DIR would beat the guard.
  for (const name of ["GIT_CONFIG_PARAMETERS", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) delete env[name];
  const git = (args) =>
    execFileSync("git", ["-c", "core.attributesFile=/dev/null", ...args], { // NOSONAR:S4036 -- git from PATH, a developer tool.
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 256 * 1024 * 1024,
      env,
    });
  const out = git(["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all"]);
  const entries = out.split("\0").filter(Boolean);
  const changed = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    changed.push(entry.slice(3));
    // A rename or copy: the next field is the old name. Both names count.
    if (entry[0] === "R" || entry[0] === "C") changed.push(entries[(index += 1)]);
  }
  // The links `npm run worktree:new` makes (node_modules, .obsidian-cache, .env): fine while they still point to the main checkout.
  const linkIntact = (name) => {
    const link = path.join(dir, name);
    if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    const target = resolved(link);
    // A dangling link is intact only when it names the main checkout's file (which may not exist yet).
    if (target === null) return path.resolve(dir, readlinkSync(link)) === path.join(main, name);
    return target === resolved(path.join(main, name));
  };
  const linkNames = new Set(WORKTREE_LINKS);
  for (let index = changed.length - 1; index >= 0; index -= 1) {
    if (linkNames.has(changed[index]) && linkIntact(changed[index])) changed.splice(index, 1);
  }
  const guarded = protectedPaths(scope);
  const isGuarded = (file) => guarded.some((root) => file === root || file.startsWith(`${root}/`));
  const allowed = (file) => ALLOWED_ROOTS[scope].some((root) => (root.endsWith("/") ? file.startsWith(root) : file === root));
  const root = realpathSync(dir);
  const flagged = [];
  for (const file of changed) {
    const parts = file.replace(/\/$/, "").split("/");
    if (!allowed(file)) flagged.push(`${file} (outside ${ALLOWED_ROOTS[scope].join(", ")})`);
    else if (isGuarded(file) || parts.some((part) => isDangerName(part) || isEnvFile(part))) flagged.push(file);
    // git shows a nested repository as one folder entry: its files are not listed, so nothing in it was checked.
    else if (file.endsWith("/")) flagged.push(`${file} (a folder git does not list file by file, such as a nested repository)`);
    else if (lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isSymbolicLink()) {
      const target = resolved(path.join(dir, file));
      if (target === null || (target !== root && !target.startsWith(`${root}/`))) flagged.push(`${file} (a link to ${target ?? readlinkSync(path.join(dir, file))}, outside the worktree)`);
      else {
        // A link inside the worktree may still point at a protected file or outside the allowed folders.
        const inside = path.relative(root, target);
        if (!allowed(inside) || inside.split("/").some(isDangerName) || isGuarded(inside)) flagged.push(`${file} (a link to ${inside}, outside the allowed folders)`);
      }
    }
  }
  if (!linkIntact("node_modules")) flagged.push("node_modules (no longer the link to the main checkout)");
  // Paths git already shows were checked above; the walk adds what git hides.
  const seen = new Set([...git(["ls-files", "-z"]).split("\0").filter(Boolean), ...changed]);
  flagged.push(...specialFiles(dir, seen));
  return { changed, flagged };
}

/**
 * Bubblewrap cannot mount on a symlink (CLAUDE.md links to AGENTS.md). For a
 * protected path that is a link into the worktree, its target is mounted
 * read-only instead; a link that leads outside is already behind the empty
 * home and main folders. The audit covers what is left.
 */
export function mountable(dir, scope) {
  const root = realpathSync(dir);
  const out = [];
  for (const relative of protectedPaths(scope)) {
    const full = path.join(dir, relative);
    if (!lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
      out.push(relative);
      continue;
    }
    const target = resolved(full);
    if (target?.startsWith(`${root}/`)) out.push(path.relative(root, target));
  }
  return [...new Set(out)];
}

function layout(main, dir) {
  const nodeDir = path.dirname(path.dirname(process.execPath));
  return { main, dir, home: os.homedir(), nodeDir, toolDirs: [OPENCODE_DIR], nodeModules: realpathSync(path.join(main, "node_modules")) };
}

/** Runs each control (must pass) and probe (must fail) in a test sandbox. @returns {number} escapes + broken controls */
export function probe(main, dir) {
  const base = { ...layout(main, dir), protect: mountable(dir, "product"), env: { PROBE_HOME: os.homedir(), PROBE_MAIN: main, PROBE_TREES: `${main}-worktrees` } };
  // null (a timeout or a spawn error) is not "blocked": it counts as broken.
  const run = (command) => spawnSync("bwrap", sandboxArgs(base, ["bash", "-c", command]), { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }).status; // NOSONAR:S4036 -- bwrap from PATH, a developer tool.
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
    const status = run(check.command);
    if (status === null) {
      bad += 1;
      console.log(`BROKEN  probe:   ${check.name} (no exit status: timeout or spawn error)`);
      continue;
    }
    const blocked = status !== 0;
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

/** Seconds from DELEGATE_TIMEOUT_SECONDS (default 3600); anything but a positive number is an error. */
export function timeoutMs(value) {
  if (value === undefined || value === "") return 3600 * 1000;
  const seconds = Number(value);
  // setTimeout fires at once above 2^31-1 ms; a day is plenty for one task.
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400) throw new Error(`DELEGATE_TIMEOUT_SECONDS must be a number of seconds from 1 to 86400, not "${value}"`);
  return seconds * 1000;
}

async function work(main, dir, promptFile, scope) {
  if (!existsSync(promptFile) || !statSync(promptFile).isFile()) throw new Error(`no prompt file ${promptFile}`);
  const timeout = timeoutMs(process.env.DELEGATE_TIMEOUT_SECONDS);
  const base = layout(main, dir);
  const key = process.env.OPENCODE_GO_API_KEY;
  if (!key) throw new Error("set OPENCODE_GO_API_KEY (or put it in the main checkout's .env)");
  delete process.env.OPENCODE_GO_API_KEY;
  const token = randomBytes(24).toString("hex");
  const proxy = createKeyProxy({ key, token });
  // Private folder (0700) for the socket and the model list; gone after the run.
  const runDir = mkdtempSync(path.join(os.tmpdir(), "delegate-run-"));
  try {
    const modelsFile = path.join(runDir, "models.json");
    // OpenCode needs the model list and the sandbox has no network: fetch it here.
    const models = await fetch(MODELS_URL, { signal: AbortSignal.timeout(30_000) });
    if (!models.ok) throw new Error(`could not fetch the model list (${models.status})`);
    writeFileSync(modelsFile, await models.text());
    const proxySocket = path.join(runDir, "proxy.sock");
    await new Promise((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(proxySocket, () => {
        proxy.off("error", reject);
        // A later proxy error ends the run fast instead of a silent hang.
        proxy.on("error", (error) => console.error(`delegate work: key proxy failed: ${error.message}`));
        resolve();
      });
    });
    return await runWorker({ main, dir, promptFile, scope, base, token, proxySocket, modelsFile, timeout });
  } finally {
    proxy.close();
    rmSync(runDir, { recursive: true, force: true });
  }
}

const MODELS_URL = "https://models.dev/api.json";

/** Inside the sandbox: a loopback TCP port that pipes to the proxy socket (OpenCode speaks HTTP over TCP). */
const FORWARDER = `const net = require("net");
net.createServer((client) => {
  const upstream = net.connect(${JSON.stringify(SANDBOX_SOCKET)});
  client.pipe(upstream); upstream.pipe(client);
  client.on("error", () => upstream.destroy()); upstream.on("error", () => client.destroy());
}).listen(${SANDBOX_PORT}, "127.0.0.1");`;

/** Exit status of the worker: its own code, 124 when our timeout killed it, 1 for any other signal or a spawn error. */
async function runWorker({ main, dir, promptFile, scope, base, token, proxySocket, modelsFile, timeout }) {
  const permissions = delegatePermissions({ mode: "work", main, edit: "*", scope });
  const env = agentEnv({ home: base.home, pathEnv: "", port: SANDBOX_PORT, token, permissions });
  delete env.PATH;
  delete env.CI;
  Object.assign(env, { OPENCODE_MODELS_PATH: SANDBOX_MODELS, OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", DELEGATE_FORWARDER: FORWARDER });
  const model = process.env.DELEGATE_MODEL || "opencode-go/deepseek-v4.1-flash";
  const opencode = ["opencode", "run", "--standalone", "--archived", "--title", `work ${path.basename(dir)}`, "--model", model];
  // The forwarder runs in the background; opencode replaces the shell and reads the prompt on stdin.
  const command = ["bash", "-c", 'node -e "$DELEGATE_FORWARDER" & sleep 0.3; exec "$@"', "worker", ...opencode];
  const args = sandboxArgs({ ...base, proxySocket, modelsFile, protect: mountable(dir, scope), env }, command);
  return await new Promise((resolve) => {
    let timedOut = false;
    const child = spawn("bwrap", args, { stdio: [openSync(promptFile, "r"), "inherit", "inherit"] }); // NOSONAR:S4036 -- bwrap from PATH, a developer tool.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
    child.on("error", (error) => {
      clearTimeout(timer);
      release();
      console.error(`delegate work: could not start bwrap: ${error.message}`);
      resolve(1);
    });
    // Ctrl-C or a kill: stop the worker, then clean up and audit as after any run (exit 130).
    let interrupted = false;
    const stop = () => {
      interrupted = true;
      child.kill("SIGKILL");
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    const release = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    };
    child.on("exit", (code) => {
      clearTimeout(timer);
      release();
      if (interrupted) console.error("delegate work: interrupted; the audit still runs");
      resolve(interrupted ? 130 : timedOut ? 124 : (code ?? 1));
    });
  });
}

function report({ changed, flagged }) {
  console.log(`\ndelegate work: ${changed.length} changed, new or ignored path(s) in the worktree:`);
  for (const file of changed) console.log(`  ${file}`);
  if (flagged.length === 0) return 0;
  console.log("delegate work: STOP. Read these before you run anything in this worktree:");
  for (const file of flagged) console.log(`  ${file}`);
  return 3;
}

/** The worktree must be a direct child of <main>-worktrees: never the main checkout or a folder above it. */
export function checkWorktree(main, dir) {
  const trees = realpathSync(`${main}-worktrees`);
  const real = realpathSync(dir);
  if (path.dirname(real) !== trees || /^\.+$/.test(path.basename(real))) throw new Error(`${dir} is not a worktree folder in ${trees}`);
}

async function main(argv) {
  const [command, main, dir, ...rest] = argv;
  if (!main || !dir) throw new Error("usage: delegate-work.mjs work|audit|probe <main> <worktree> ...");
  checkWorktree(main, dir);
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
    // exitCode, not exit(): exit() can cut a long audit list that goes into a pipe.
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`delegate work: ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  }
}
