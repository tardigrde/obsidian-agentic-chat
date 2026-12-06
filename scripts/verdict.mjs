#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the verdict or the review errors. */
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * The agent-review verdict, written by this script from the run (BRAIN-44 P3,
 * R2 and R3). The reviewer model writes only a JSON review: what changed in
 * behavior, the witness result, and each finding with the command it ran and
 * that command's output. The script refuses an unproven or incomplete review,
 * computes the verdict from the proven findings, and renders the comment that
 * `check-review-gate.mjs` reads. The model never types the verdict.
 *
 *   node scripts/verdict.mjs --review <json> --finder <opencode.md> --head <sha> --reviewer <name> --out <md>
 */

const STATUSES = new Set(["confirmed", "rejected"]);
const SOURCES = new Set(["finder", "own"]);
const OUTPUT_CHARS = 200;
const MAX_LISTED = 10;

/** The state line and the `file:line` of each finding of the finder file (`OpenCode job: none` since the finder was removed). */
export function parseFinder(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const state = /^OpenCode job:\s*(\w+)/.exec(lines[0] ?? "")?.[1] ?? "unknown";
  const findings = state === "pass" ? lines.filter((line) => line.startsWith("- ")) : [];
  // A finding without file:line has no location; it is answered by count.
  const locations = findings.flatMap((line) => /^- (\S+:\d+)/.exec(line)?.[1] ?? []);
  return { state, count: findings.length, locations };
}

const filled = (value) => typeof value === "string" && value.trim() !== "";
const where = (finding) => `${finding?.file ?? "?"}:${finding?.line ?? "?"}`;

/**
 * The finder findings with no answer. Each answer covers one finding: at its
 * file:line first (so two findings at one line need two answers), then any
 * finding the finder gave without a location.
 */
function unanswered(findings, finder) {
  const answers = findings.filter((finding) => finding?.source === "finder").map(where);
  const left = [...answers];
  const locations = [];
  for (const location of finder.locations ?? []) {
    const index = left.indexOf(location);
    if (index >= 0) left.splice(index, 1);
    else locations.push(location);
  }
  const withoutLocation = finder.count - (finder.locations ?? []).length;
  const count = locations.length + Math.max(0, withoutLocation - left.length);
  return { count, locations };
}

/** Every reason this review cannot become a verdict. Empty when it can. */
export function validateReview(review, finder) {
  if (!review || typeof review !== "object" || !Array.isArray(review.findings)) {
    return ["the review must be a JSON object with a findings array"];
  }
  const errors = [];
  if (!filled(review.behaviorChange)) errors.push('behaviorChange is required: "none" or one line');
  if (!filled(review.witness)) errors.push("witness is required: its result, or why none is needed");
  for (const finding of review.findings) {
    if (!STATUSES.has(finding?.status)) errors.push(`${where(finding)}: status must be confirmed or rejected`);
    if (!SOURCES.has(finding?.source)) errors.push(`${where(finding)}: source must be finder or own`);
    if (!filled(finding?.file) || !filled(finding?.claim)) errors.push(`${where(finding)}: file and claim are required`);
    // R3: a finding is proven or rejected by a run, not by reading.
    if (!filled(finding?.command) || !filled(finding?.output)) {
      errors.push(`${where(finding)}: a finding needs the command you ran and its output`);
    }
    // One predicate decides FAIL and the rendered tag, so "true" cannot render as blocking and pass.
    if (finding?.status === "confirmed" && typeof finding.blocks !== "boolean") {
      errors.push(`${where(finding)}: blocks must be true or false`);
    }
  }
  if (finder.state === "pass") {
    const missing = unanswered(review.findings, finder);
    if (missing.count > 0) {
      const named = missing.locations.length > 0 ? `; not answered: ${missing.locations.join(", ")}` : "";
      errors.push(
        `${finder.count - missing.count} of ${finder.count} finder findings answered${named}. Confirm or reject each one with a run, at its file and line`,
      );
    }
  }
  return errors;
}

function oneLine(text, max) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function tagOf(finding) {
  if (finding.status !== "confirmed") return "rejected";
  return finding.blocks === true ? "confirmed, blocks" : "confirmed";
}

function finderLine(finder, confirmed) {
  if (finder.state === "none") return "Finder: none. The reviewer's own findings decide.";
  if (finder.state === "skipped") return "Finder: skipped (draft, fork, or bot PR). The reviewer's own findings decide.";
  if (finder.state !== "pass") return `Finder: ${finder.state} at this head. Its findings were not read, so the review is not complete.`;
  const fromFinder = confirmed.filter((finding) => finding.source === "finder").length;
  return `Finder: pass, ${finder.count} findings (${fromFinder} confirmed)`;
}

/** The verdict comment. Call only with a review that `validateReview` accepted. */
export function renderVerdict({ head, patch, reviewer, finder, review }) {
  const confirmed = review.findings.filter((finding) => finding.status === "confirmed");
  const rejected = review.findings.length - confirmed.length;
  // A skipped finder (draft, fork, or bot PR) is not a failure: the reviewer's own findings decide.
  const finderRan = ["pass", "skipped", "none"].includes(finder.state);
  let verdict = "PASS";
  if (confirmed.length > 0) verdict = "PASS+NOTES";
  if (!finderRan || confirmed.some((finding) => finding.blocks === true)) verdict = "FAIL";
  const lines = [
    `Verdict: ${verdict}`,
    `Head: ${head}`,
    // The diff key (git patch-id --stable): the gate reuses this verdict at any head with the same diff.
    ...(patch ? [`Patch: ${patch}`] : []),
    `Reviewer: ${reviewer}`,
    // delegate.sh posts only after ci and e2e pass at this head; the gate checks it again.
    "Fast lane: CI (ci + e2e green at this head)",
    `Behavior change: ${oneLine(review.behaviorChange, 160)}`,
    `Witness: ${oneLine(review.witness, 160)}`,
    finderLine(finder, confirmed),
  ];
  const listed = [...confirmed, ...review.findings.filter((finding) => finding.status === "rejected")].slice(0, MAX_LISTED);
  for (const finding of listed) {
    lines.push(
      `- ${tagOf(finding)}: \`${where(finding)}\` ${oneLine(finding.claim, 160)}`,
      `  \`${oneLine(finding.command, 120)}\` → ${oneLine(finding.output, OUTPUT_CHARS)}`,
    );
  }
  if (review.findings.length > MAX_LISTED) lines.push(`- ${review.findings.length - MAX_LISTED} more (${rejected} rejected in all)`);
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.replace(/^--/, "");
    if (!["review", "finder", "head", "patch", "reviewer", "out"].includes(key ?? "")) throw new Error(`unknown option ${argv[index]}`);
    options[key] = argv[index + 1];
  }
  for (const key of ["review", "finder", "head", "reviewer", "out"]) {
    if (!options[key]) throw new Error(`--${key} is required`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  let review;
  try {
    review = JSON.parse(readFileSync(options.review, "utf8"));
  } catch (error) {
    review = null;
    console.error(`verdict: cannot read the review: ${error.message}`);
  }
  const finder = parseFinder(readFileSync(options.finder, "utf8"));
  const errors = validateReview(review, finder);
  if (errors.length > 0) {
    console.error("verdict: the review is not complete, nothing was written:");
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const text = renderVerdict({ head: options.head, patch: options.patch, reviewer: options.reviewer, finder, review });
  writeFileSync(options.out, text);
  console.log(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
