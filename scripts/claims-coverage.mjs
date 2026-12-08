#!/usr/bin/env node
/* eslint-disable no-console -- a report for people. */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseClaims, scenarioClaimIds } from "./claims.mjs";

/**
 * Claim coverage (testing v2): for every agreed claim in the feature map, is
 * there a scenario that names it, an app-level test (under `test/e2e/`) that
 * the row cites, or only a unit test? And does each risk claim have a scenario?
 * A report, never a gate: the exit code is 0.
 *
 *   npm run claims:coverage
 */

const FEATURES_DIR = ".agents/skills/app/features";
const SCENARIOS_DIR = "test/e2e/scenarios";

/**
 * The claims whose harm is money, a vault change, privacy, or data loss. The
 * list is the owner's (2026-12-08); changing it needs the owner.
 */
export const RISK_CLAIMS = [
  "APPR-1", "APPR-2", "APPR-3", "APPR-4", "APPR-5", "APPR-6", "APPR-7", "APPR-8", "APPR-9", "APPR-10", "APPR-11",
  "TURN-3", "TURN-11", "TURN-12", "TURN-13",
  "OPEN-4", "OPEN-5",
  "SUB-1", "SUB-2", "SUB-3", "SUB-4", "SUB-5", "SUB-6", "SUB-7", "SUB-8",
  "SESS-2", "SESS-7", "SESS-10",
  "CMD-7", "CMD-12",
  "MCP-1",
];

/** Counts per feature file and in total, from parsed claims and the scenarios' claim lists. */
export function coverage({ claims, scenarioIds, riskClaims = RISK_CLAIMS }) {
  const withScenario = new Set(scenarioIds);
  const byFile = new Map();
  const total = { agreed: 0, scenario: 0, appProof: 0, unitOnly: [] };
  for (const claim of claims.filter((entry) => entry.agreed)) {
    const row = byFile.get(claim.file) ?? { agreed: 0, scenario: 0, appProof: 0, unitOnly: [] };
    const scenario = withScenario.has(claim.id);
    const appProof = scenario || claim.tests.some((ref) => ref.path.startsWith("test/e2e/"));
    for (const target of [row, total]) {
      target.agreed += 1;
      if (scenario) target.scenario += 1;
      if (appProof) target.appProof += 1;
      else target.unitOnly.push(claim.id);
    }
    byFile.set(claim.file, row);
  }
  const riskWithoutScenario = riskClaims.filter((id) => !withScenario.has(id));
  return { byFile, total, riskWithoutScenario, riskTotal: riskClaims.length };
}

export function formatReport(result) {
  const lines = ["claim coverage (agreed claims)", ""];
  for (const [file, row] of [...result.byFile].sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`  ${file.padEnd(34)} agreed ${String(row.agreed).padStart(2)}  scenario ${String(row.scenario).padStart(2)}  app proof ${String(row.appProof).padStart(2)}  unit only ${row.unitOnly.length}`);
  }
  const { total } = result;
  lines.push("", `  total: agreed ${total.agreed}, with a scenario ${total.scenario}, with an app proof ${total.appProof}, unit only ${total.unitOnly.length}`);
  if (total.unitOnly.length > 0) lines.push(`  unit only: ${total.unitOnly.join(", ")}`);
  lines.push("", `  risk claims: ${result.riskTotal - result.riskWithoutScenario.length} of ${result.riskTotal} have a scenario`);
  if (result.riskWithoutScenario.length > 0) lines.push(`  risk claims without a scenario: ${result.riskWithoutScenario.join(", ")}`);
  return lines.join("\n");
}

export function readCoverage(cwd = process.cwd()) {
  const featuresDir = path.join(cwd, FEATURES_DIR);
  const claims = readdirSync(featuresDir)
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .flatMap((file) => parseClaims(readFileSync(path.join(featuresDir, file), "utf8"), file));
  const scenariosDir = path.join(cwd, SCENARIOS_DIR);
  const scenarioIds = readdirSync(scenariosDir)
    .filter((file) => file.endsWith(".scenario.ts"))
    .flatMap((file) => scenarioClaimIds(readFileSync(path.join(scenariosDir, file), "utf8")).flat());
  return coverage({ claims, scenarioIds });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(formatReport(readCoverage()));
}
