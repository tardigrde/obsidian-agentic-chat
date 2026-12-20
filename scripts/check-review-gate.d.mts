export interface ReviewComment {
  author: string;
  body: string;
  authorType?: string;
  authorAssociation?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ReviewGateInput {
  comments: ReviewComment[];
  author: string;
  headSha: string;
  changedLines: number;
  changedFiles: number;
  labels?: string[];
  singleAccount?: boolean;
  ciGreen?: boolean;
  /** A bot opened the PR (Renovate, Dependabot): no verdict needed. */
  authorIsBot?: boolean;
  recorded?: { verdict: string; reviewer: string } | null;
  /** False when the diff has no path under `src/`: no verdict needed. */
  touchesSrc?: boolean;
  /** `git patch-id --stable` of the PR diff: a verdict with the same `Patch:` still applies. */
  patchId?: string | null;
}

export interface ReviewGateResult {
  ok: boolean;
  /** No verdict yet: waiting, not a defect. */
  pending?: boolean;
  noSrc?: boolean;
  errors: string[];
  record: { verdict: string; reviewer: string } | null;
  verdict: string | null;
  reviewer: string | null;
  commentsAtHead: number;
  /** Later verdicts at this head; the first one is final. */
  ignoredAtHead: number;
  sizeNotes: string[];
}

export function isGeneratedFile(file: string): boolean;
/** Why a comment is not a verdict (the failing line), or null when it parses. */
export function verdictProblem(body: string | null | undefined): string | null;

export function parseVerdict(
  body: string | null | undefined,
): { verdict: string; head: string; reviewer: string; citesCi: boolean } | null;
export function sizeNotes(input: { changedLines: number; changedFiles: number; labels?: string[] }): string[];
export function formatReport(
  result: ReviewGateResult,
  size: { changedLines: number; changedFiles: number },
): string[];
export function reviewGate(input: ReviewGateInput): ReviewGateResult;
export function readNumstat(base: string, head: string, cwd?: string): string;
export function measureNumstat(output: string): { changedLines: number; changedFiles: number };
export const RECORD_TITLE: string;
export function recordLine(verdict: { verdict: string; reviewer: string | null }, headSha: string): string;
export function firstRecorded(runs: Array<{ startedAt: string; messages?: string[] }>, headSha: string): { verdict: string; reviewer: string } | null;

export function readPatchId(base: string, head: string, cwd?: string): string | null;
export function touchesSrcFiles(nameOnlyOutput: string): boolean;
export function isRenovatePr(input: { ref?: string | null; sameRepo?: boolean; authorAssociation?: string | null }): boolean;
export function pullAuthorIsBot(pull: unknown, repository: string): boolean;
export function readNameOnly(base: string, head: string, cwd?: string): string;
export const STATUS_CONTEXT: string;
export function statusFor(result: Partial<ReviewGateResult>): { state: "success" | "failure" | "pending"; description: string };
export function isCiReviewer(comment: { author?: string }, parsed: { reviewer?: string | null } | null | undefined): boolean;
