#!/usr/bin/env node
/* eslint-disable no-console -- CI prints the guard result. */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { APPROVAL_LABEL, guardResult, parseClaims } from "./claims.mjs";

/**
 * The agreed-claims guard (BRAIN-44 P6), run by the Witness workflow from the
 * trusted base. It fails a PR that adds, edits, or removes an agreed claim, or
 * deletes or renames a test that an agreed claim cites, unless the PR has the
 * `claims-approved` label. A cited test that is only edited passes and is listed
 * as a note for the reviewer. The agent adds that label only after the owner's ok
 * in the conversation, and quotes the ok in the PR body.
 *
 *   BASE_SHA=<sha> PR_LABELS=a,b node scripts/check-claims-guard.mjs
 */

const FEATURES_DIR = ".agents/skills/app/features";

/** A file's text at `ref`, or null when the tree has no such file. A file the tree lists but git cannot read fails the guard (closed). */
function gitShow(ref, file, cwd) {
  const listed = execFileSync("git", ["ls-tree", "--name-only", ref, "--", file], { cwd, encoding: "utf8" }).trim(); // NOSONAR:S4036 -- git from PATH.
  if (!listed) return null;
  return execFileSync("git", ["show", `${ref}:${file}`], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); // NOSONAR:S4036 -- git from PATH.
}

function readHead(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function journeys(read, list) {
  return list.filter((file) => file.endsWith(".md") && file !== "README.md").flatMap((file) => parseClaims(read(`${FEATURES_DIR}/${file}`) ?? "", file));
}

/** The base's journey files. A base without the map has none; any other git error fails the guard (closed). */
function baseJourneyFiles(base, cwd) {
  execFileSync("git", ["cat-file", "-e", `${base}^{commit}`], { cwd, stdio: "ignore" }); // NOSONAR:S4036 -- throws when the base is not readable.
  try {
    execFileSync("git", ["cat-file", "-e", `${base}:${FEATURES_DIR}`], { cwd, stdio: "ignore" }); // NOSONAR:S4036 -- git from PATH.
  } catch {
    return []; // the base has no feature map yet
  }
  // Any error past this point is a broken read: let it fail the guard.
  return execFileSync("git", ["ls-tree", "--name-only", `${base}:${FEATURES_DIR}`], { cwd, encoding: "utf8" }).split("\n").filter(Boolean); // NOSONAR:S4036 -- git from PATH.
}

export function runGuard({ base, labels, cwd = process.cwd() }) {
  const readBase = (file) => gitShow(base, file, cwd);
  const headRead = (file) => readHead(path.join(cwd, file));
  const headFiles = readdirSync(path.join(cwd, FEATURES_DIR));
  const { violations, notes } = guardResult({
    baseClaims: journeys(readBase, baseJourneyFiles(base, cwd)),
    headClaims: journeys(headRead, headFiles),
    readBase,
    readHead: headRead,
  });
  const approved = labels.includes(APPROVAL_LABEL);
  return { violations, notes, approved, ok: violations.length === 0 || approved };
}

function main() {
  const base = process.env.BASE_SHA;
  if (!base) throw new Error("BASE_SHA is required");
  const labels = (process.env.PR_LABELS ?? "").split(",").map((label) => label.trim()).filter(Boolean);
  const result = runGuard({ base, labels });
  for (const note of result.notes) console.log(`  note: ${note}`);
  if (result.violations.length === 0) {
    console.log(`claims guard: PASS (no agreed claim changed, no cited test gone${result.notes.length > 0 ? `; ${result.notes.length} cited test(s) edited, see the notes` : ""})`);
    return;
  }
  for (const violation of result.violations) console.log(`  ${violation}`);
  if (result.approved) {
    console.log(`claims guard: PASS with the ${APPROVAL_LABEL} label (${result.violations.length} agreed change(s); the PR body must quote the owner's ok)`);
    return;
  }
  console.error(`claims guard: FAIL. ${result.violations.length} change(s) to what the owner agreed. Ask the owner; with their ok, add the ${APPROVAL_LABEL} label and quote the ok in the PR body.`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
