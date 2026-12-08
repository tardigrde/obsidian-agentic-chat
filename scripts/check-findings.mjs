#!/usr/bin/env node
/* eslint-disable no-console -- CI prints the check result. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { testBlock } from "./claims.mjs";

/**
 * The findings regression compiler (plan B6). Every confirmed S1 or S2 finding
 * of a release review has a test that fails without the fix, or a written
 * waiver. `test/findings/<release>.json`:
 *
 *   { "release": "1.2.0", "findings": [
 *     { "id": "L4", "severity": "S1", "title": "...", "test": "test/x.test.ts#title" },
 *     { "id": "SC-2", "severity": "S2", "title": "...", "waived": "why, and where it is tracked" } ] }
 *
 * The check fails when an S1 or S2 finding has neither, when a test ref does
 * not resolve to a test that runs, or when a waiver is too short to be a
 * reason. A finding of another severity may have neither. The `release` lane
 * runs it, so a release cannot go out with an unanswered finding.
 */

const DIR = "test/findings";
const MIN_REASON = 30;
const NEEDS_ANSWER = new Set(["S1", "S2"]);

export function findingErrors(file, data, readFile) {
  const errors = [];
  const seen = new Set();
  for (const finding of data.findings ?? []) {
    const where = `${file}: ${finding.id ?? "(no id)"}`;
    if (!finding.id) errors.push(`${where}: a finding needs an id`);
    else if (seen.has(finding.id)) errors.push(`${where}: duplicate id`);
    else seen.add(finding.id);
    if (!["S1", "S2", "S3", "S4"].includes(finding.severity)) errors.push(`${where}: severity must be S1, S2, S3 or S4`);
    const answered = Boolean(finding.test) || Boolean(finding.waived);
    if (NEEDS_ANSWER.has(finding.severity) && !answered) errors.push(`${where}: ${finding.severity} finding has no test and no waiver`);
    if (finding.test && finding.waived) errors.push(`${where}: has both a test and a waiver: keep one`);
    if (finding.waived && finding.waived.trim().length < MIN_REASON) errors.push(`${where}: the waiver is too short to be a reason`);
    if (finding.test) {
      const [testPath, ...rest] = finding.test.split("#");
      const title = rest.join("#");
      const text = testPath.startsWith("test/") ? readFile(testPath) : null;
      if (text === null) errors.push(`${where}: test file ${testPath} is not under test/ or does not exist`);
      else if (!title || testBlock(text, title) === null) errors.push(`${where}: no test titled "${title}" in ${testPath}`);
    }
  }
  return errors;
}

export function runCheck(root = process.cwd()) {
  const dir = path.join(root, DIR);
  if (!existsSync(dir)) return [];
  const readFile = (file) => (existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : null);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => findingErrors(`${DIR}/${name}`, JSON.parse(readFileSync(path.join(dir, name), "utf8")), readFile));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const errors = runCheck();
  if (errors.length > 0) {
    console.error(`findings are not all answered:\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
  console.log("findings ok: every S1 and S2 finding has a test or a waiver");
}
