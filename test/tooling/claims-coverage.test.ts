import { describe, expect, it } from "vitest";
import { parseClaims } from "../../scripts/claims.mjs";
import { RISK_CLAIMS, coverage, formatReport, readCoverage } from "../../scripts/claims-coverage.mjs";

const table = (...rows: string[]) => ["# J", "", "## Claims", "", "| ID | Claim | Status | Tests |", "|---|---|---|---|", ...rows, "", "## Sub-features", ""].join("\n");
const claims = parseClaims(
  table(
    "| APPR-1 | A write asks before it changes the vault. | agreed 2026-12-04 | `test/unit/a.test.ts#asks` |",
    "| APPR-2 | A denied write changes nothing at all. | agreed 2026-12-04 | `test/e2e/specs/x.e2e.ts#denies` |",
    "| APPR-3 | A cap stops a tool batch from spending. | agreed 2026-12-04 | `test/unit/b.test.ts#caps` |",
    "| APPR-4 | A draft claim is not counted at all. | draft | NONE |",
  ),
  "approval.md",
);

describe("claim coverage", () => {
  it("counts a scenario, an app proof, and a unit-only claim; a draft claim is left out", () => {
    const result = coverage({ claims, scenarioIds: ["APPR-3"], riskClaims: ["APPR-1", "APPR-3"] });
    expect(result.total).toEqual({ agreed: 3, scenario: 1, appProof: 2, unitOnly: ["APPR-1"] });
    expect(result.riskWithoutScenario).toEqual(["APPR-1"]);
  });

  it("lists the risk claims that have no scenario, by ID, in the report", () => {
    const report = formatReport(coverage({ claims, scenarioIds: [], riskClaims: ["APPR-1", "APPR-9"] }));
    expect(report).toContain("unit only: APPR-1");
    expect(report).toContain("risk claims without a scenario: APPR-1, APPR-9");
  });

  it("keeps the fixed list of 31 risk claims", () => {
    expect(RISK_CLAIMS).toHaveLength(31);
    expect(new Set(RISK_CLAIMS).size).toBe(31);
  });

  it("reads the real feature map and the scenarios", () => {
    const result = readCoverage();
    expect(result.total.agreed).toBeGreaterThan(70);
    expect(result.total.scenario).toBeGreaterThan(5);
  });
});
