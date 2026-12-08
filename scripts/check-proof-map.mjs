#!/usr/bin/env node
/* eslint-disable no-console -- CI prints the check result. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseClaims } from "./claims.mjs";

/**
 * The proof map (plan B6): for the claims where a quiet break costs the user
 * money, privacy, or a vault change, name the sabotages that prove the tests
 * would notice, or write down why there is none yet.
 *
 * `.agents/skills/app/features/proof-map.json` holds one row per claim:
 *   { "APPR-7": { "sabotage": ["APPR-chat-grant-recursive"] } }
 *   { "APPR-1": { "exempt": "why no corpus entry can prove it yet" } }
 * A named sabotage is a topic link: the baseline says some test of the suite catches it,
 * not that the claim's own cited test does (the baseline does not record which test).
 * Do not name a sabotage for a claim whose cited tests run none of the sabotaged code.
 * `required` lists the claims that need a row. The check fails when a required
 * claim has no row, a row names a claim that is not in the map, a sabotage id
 * is not in the corpus or not in `test/sabotage/baseline.json` `caught`, or an
 * exemption is too short to be a reason. It does not edit any claim row, so it
 * needs no owner approval to add a row.
 */

const FEATURES_DIR = ".agents/skills/app/features";
const CORPUS_DIR = "test/sabotage";
const MIN_REASON = 30;

export function proofMapErrors({ map, claimIds, corpusIds, caughtIds }) {
  const errors = [];
  const rows = map.claims ?? {};
  for (const id of map.required ?? []) {
    if (!claimIds.has(id)) errors.push(`required claim ${id} is not in the feature map`);
    if (!rows[id]) errors.push(`required claim ${id} has no proof-map row: name a sabotage or write an exemption`);
  }
  for (const [id, row] of Object.entries(rows)) {
    if (!claimIds.has(id)) errors.push(`proof-map row ${id} names a claim that is not in the feature map`);
    const sabotage = row.sabotage ?? [];
    if (sabotage.length === 0 && !row.exempt) errors.push(`proof-map row ${id} has neither a sabotage nor an exemption`);
    if (sabotage.length > 0 && row.exempt) errors.push(`proof-map row ${id} has both a sabotage and an exemption: keep one`);
    if (row.exempt && row.exempt.trim().length < MIN_REASON) errors.push(`proof-map row ${id}: the exemption is too short to be a reason`);
    for (const sabotageId of sabotage) {
      if (!corpusIds.has(sabotageId)) errors.push(`proof-map row ${id}: sabotage ${sabotageId} is not in the corpus`);
      else if (!caughtIds.has(sabotageId)) errors.push(`proof-map row ${id}: sabotage ${sabotageId} survives (it is not in the baseline's caught list)`);
    }
  }
  return errors;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function runCheck(root = process.cwd()) {
  const featuresDir = path.join(root, FEATURES_DIR);
  const claimIds = new Set();
  for (const file of readdirSync(featuresDir).filter((name) => name.endsWith(".md") && name !== "README.md")) {
    for (const claim of parseClaims(readFileSync(path.join(featuresDir, file), "utf8"), file)) claimIds.add(claim.id);
  }
  const corpusIds = new Set();
  for (const file of readdirSync(path.join(root, CORPUS_DIR)).filter((name) => name.endsWith(".json") && name !== "baseline.json")) {
    for (const entry of readJson(path.join(root, CORPUS_DIR, file))) corpusIds.add(entry.id);
  }
  const caughtIds = new Set(readJson(path.join(root, CORPUS_DIR, "baseline.json")).caught ?? []);
  const mapFile = path.join(featuresDir, "proof-map.json");
  if (!existsSync(mapFile)) return ["proof-map.json is missing"];
  return proofMapErrors({ map: readJson(mapFile), claimIds, corpusIds, caughtIds });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const errors = runCheck();
  if (errors.length > 0) {
    console.error(`proof map is wrong:\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
  const map = readJson(path.join(FEATURES_DIR, "proof-map.json"));
  const rows = Object.values(map.claims ?? {});
  console.log(`proof map ok: ${rows.filter((row) => row.sabotage?.length).length} claims name a caught sabotage, ${rows.filter((row) => row.exempt).length} have a written exemption`);
}
