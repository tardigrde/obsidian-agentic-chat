#!/usr/bin/env node
/**
 * Capture upgrade fixtures from a released version (#290).
 *
 *   npm run capture:release-fixtures -- <tag>
 *   npm run capture:release-fixtures -- <tag> --requests
 *
 * Checks out <tag> in a temporary worktree, links this checkout's
 * node_modules, and runs scripts/release-fixtures/capture.spec.ts with the
 * release's own vitest config. Output: test/fixtures/releases/<tag>/
 * (data.json, secrets.json, sessions/*.jsonl). Commit the result; the
 * upgrade tests in test/acceptance/upgrade-fixtures.test.ts load every captured release.
 *
 * With --requests it captures what the release sent over the wire instead
 * (requests.json, read by test/acceptance/release-requests.test.ts). The release must run
 * with ITS OWN dependencies (a newer pi-ai shapes requests differently), so the
 * script runs `npm ci --ignore-scripts` in the checkout: it needs the network
 * and about a minute. It touches only requests.json in the fixture folder.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

const tag = process.argv[2];
const requestsMode = process.argv.includes("--requests");
if (!tag || !/^\d+\.\d+\.\d+$/.test(tag)) {
  console.error("usage: npm run capture:release-fixtures -- <version tag, e.g. 0.51.10>");
  process.exit(2);
}
const root = process.cwd();
const releasesDir = path.resolve(root, "test", "fixtures", "releases");
// The tag matched x.y.z above; also confirm the resolved folder stays inside.
const out = path.resolve(releasesDir, tag);
if (path.dirname(out) !== releasesDir || !out.startsWith(`${releasesDir}${path.sep}`)) {
  console.error(`refusing to write outside ${releasesDir}`);
  process.exit(2);
}
const work = mkdtempSync(path.join(tmpdir(), "release-fixture-"));
const checkout = path.join(work, "src");
// NOSONAR:S4036 -- git is the repository tool, resolved from PATH like the other scripts.
const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "inherit" }); // NOSONAR:S4036
try {
  git("worktree", "add", "--detach", checkout, tag);
  if (requestsMode) captureRequests(checkout);
  else captureSession(checkout);
} finally {
  try {
    git("worktree", "remove", "--force", checkout);
  } catch {
    // Best-effort: the temp tree is removed below regardless.
  }
  rmSync(work, { recursive: true, force: true });
  rmSync(`${out}.staging`, { recursive: true, force: true });
}

/** The release's wire requests, from the release's own code and dependencies. */
function captureRequests(checkout) {
  const dir = path.join(root, "scripts", "release-fixtures");
  copyFileSync(path.join(dir, "requests.spec.ts"), path.join(checkout, "test", "__release_requests.test.ts"));
  copyFileSync(path.join(dir, "requests-core.ts"), path.join(checkout, "test", "__release_requests_core.ts"));
  // NOSONAR:S4036 -- npm is the repository tool, resolved from PATH like the other scripts.
  execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: checkout, stdio: "inherit" }); // NOSONAR:S4036
  const staged = `${out}.staging`;
  rmSync(staged, { recursive: true, force: true });
  execFileSync(process.execPath, [path.join(checkout, "node_modules", "vitest", "vitest.mjs"), "run", ...(existsSync(path.join(checkout, "config", "vitest.config.ts")) ? ["--config", "config/vitest.config.ts"] : []), path.join(checkout, "test", "__release_requests.test.ts")], {
    cwd: checkout,
    stdio: "inherit",
    env: { ...process.env, RELEASE_FIXTURE_OUT: staged },
  });
  if (!existsSync(path.join(staged, "requests.json"))) throw new Error("capture produced no requests.json; the committed fixture is unchanged");
  mkdirSync(out, { recursive: true });
  copyFileSync(path.join(staged, "requests.json"), path.join(out, "requests.json"));
  process.stdout.write(`release fixtures: wrote ${path.relative(root, path.join(out, "requests.json"))}\n`);
}

function captureSession(checkout) {
  symlinkSync(path.join(root, "node_modules"), path.join(checkout, "node_modules"));
  const spec = path.join(checkout, "test", "__release_fixture_capture.test.ts");
  copyFileSync(path.join(root, "scripts", "release-fixtures", "capture.spec.ts"), spec);
  // Capture into a temp folder and swap only after it validates, so a failed
  // run never deletes the committed fixture.
  // Stage next to the target: a rename from the OS temp dir can cross devices.
  const staged = `${out}.staging`;
  rmSync(staged, { recursive: true, force: true });
  execFileSync(process.execPath, [path.join(root, "node_modules", "vitest", "vitest.mjs"), "run", ...(existsSync(path.join(checkout, "config", "vitest.config.ts")) ? ["--config", "config/vitest.config.ts"] : []), spec], {
    cwd: checkout,
    stdio: "inherit",
    env: { ...process.env, RELEASE_FIXTURE_OUT: staged },
  });
  const sessions = existsSync(path.join(staged, "sessions")) ? readdirSync(path.join(staged, "sessions")) : [];
  if (!existsSync(path.join(staged, "data.json")) || !sessions.some((file) => file.endsWith(".jsonl"))) {
    throw new Error("capture produced no data.json or no session JSONL; the committed fixture is unchanged");
  }
  const previous = `${out}.previous`;
  rmSync(previous, { recursive: true, force: true });
  if (existsSync(out)) renameSync(out, previous);
  try {
    renameSync(staged, out);
  } catch (error) {
    if (existsSync(previous)) renameSync(previous, out);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
  process.stdout.write(`release fixtures: wrote ${path.relative(root, out)}\n`);
}
