export interface ClaimRef {
  path: string;
  anchor: string;
}
export interface Claim {
  file: string;
  line: number;
  id: string;
  claim: string;
  status: string;
  agreed: boolean;
  tests: ClaimRef[];
  testsCell: string;
}
export const CLAIMS_HEADING: string;
export const APPROVAL_LABEL: string;
export function parseClaims(text: string, file: string): Claim[];
export function checkClaims(claims: Claim[], checkRef: (ref: ClaimRef, where: string) => string[]): string[];
export function testBlock(text: string, title: string): string | null;
export interface GuardInput {
  baseClaims: Claim[];
  headClaims: Claim[];
  readBase: (file: string) => string | null;
  readHead: (file: string) => string | null;
}
export function guardResult(input: GuardInput): { violations: string[]; notes: string[] };
export function guardViolations(input: {
  baseClaims: Claim[];
  headClaims: Claim[];
  readBase: (file: string) => string | null;
  readHead: (file: string) => string | null;
}): string[];
export function featureClaimIds(text: string): string[];
export function scenarioClaimIds(text: string): string[][];
