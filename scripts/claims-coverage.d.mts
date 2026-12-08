import type { Claim } from "./claims.mjs";
export const RISK_CLAIMS: string[];
export interface CoverageRow {
  agreed: number;
  scenario: number;
  appProof: number;
  unitOnly: string[];
}
export interface CoverageResult {
  byFile: Map<string, CoverageRow>;
  total: CoverageRow;
  riskWithoutScenario: string[];
  riskTotal: number;
}
export function coverage(input: { claims: Claim[]; scenarioIds: string[]; riskClaims?: string[] }): CoverageResult;
export function formatReport(result: CoverageResult): string;
export function readCoverage(cwd?: string): CoverageResult;
