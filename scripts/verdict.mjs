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

/** The state line and finding count of a `delegate-opencode.mjs` file. */
export function parseFinder(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const state = /^OpenCode job:\s*(\w+)/.exec(lines[0] ?? "")?.[1] ?? "unknown";
  const count = state === "pass" ? lines.filter((line) => line.startsWith("- ")).length : 0;
  return { state, count };
}

const filled = (value) => typeof value === "string" && value.trim() !== "";
const where = (finding) => `${finding.file ?? "?"}:${finding.line ?? "?"}`;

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
  }
  const answered = review.findings.filter((finding) => finding?.source === "finder").length;
  if (finder.state === "pass" && answered < finder.count) {
    errors.push(`${answered} of ${finder.count} finder findings answered; confirm or reject each one with a run`);
  }
  return errors;
}

function oneLine(text, max) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function tagOf(finding) {
  if (finding.status !== "confirmed") return "rejected";
  return finding.blocks ? "confirmed, blocks" : "confirmed";
}

function finderLine(finder, confirmed) {
  if (finder.state !== "pass") return `Finder: ${finder.state} at this head. Its findings were not read, so the review is not complete.`;
  const fromFinder = confirmed.filter((finding) => finding.source === "finder").length;
  return `Finder: pass, ${finder.count} findings (${fromFinder} confirmed)`;
}

/** The verdict comment. Call only with a review that `validateReview` accepted. */
export function renderVerdict({ head, reviewer, finder, review }) {
  const confirmed = review.findings.filter((finding) => finding.status === "confirmed");
  const rejected = review.findings.length - confirmed.length;
  const finderRan = finder.state === "pass";
  let verdict = "PASS";
  if (confirmed.length > 0) verdict = "PASS+NOTES";
  if (!finderRan || confirmed.some((finding) => finding.blocks === true)) verdict = "FAIL";
  const lines = [
    `Verdict: ${verdict}`,
    `Head: ${head}`,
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
    if (!["review", "finder", "head", "reviewer", "out"].includes(key ?? "")) throw new Error(`unknown option ${argv[index]}`);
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
  const text = renderVerdict({ head: options.head, reviewer: options.reviewer, finder, review });
  writeFileSync(options.out, text);
  console.log(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
