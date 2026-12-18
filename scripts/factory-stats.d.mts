export interface StatsPr {
  number: number;
  title: string;
  body: string;
  comments: string[];
  ciRuns: Array<{ conclusion: string; seconds: number }>;
}
export interface FactoryStats {
  window: number;
  fixShare: number;
  foundBy: Record<string, number>;
  foundByNamed: number;
  fixes: number;
  gateCatchShare: number | null;
  ciRunsPerPr: number | null;
  verdictsPerPr: number | null;
  greenCiSeconds: number | null;
}
export function summarize(prs: StatsPr[]): FactoryStats;
export function formatTable(stats: FactoryStats): string;
export function selectWindow<T extends { mergedAt?: string; author?: { login?: string; is_bot?: boolean } }>(prs: T[], window: number | { prs?: number; days?: number; now?: number }): T[];
export function parseWindow(args: string[]): { prs?: number; days?: number };
export function ciRunsOldestFirst(runs: Array<{ conclusion: string; startedAt: string; updatedAt: string }>): Array<{ conclusion: string; seconds: number }>;
export function ciRunsForPr(runs: Array<{ headSha: string; conclusion: string; startedAt: string; updatedAt: string }>, shas: readonly string[]): Array<{ conclusion: string; seconds: number }>;
export function mergedListArgs(since: string, limit: number): string[];
export const EMBER_PRICES: { input: number; output: number; reasoning: number; cacheRead: number };
export interface ReviewerUsage {
  steps: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  seconds: number;
  lines: number;
}
export function parseReviewerUsage(logText: string): ReviewerUsage;
export function reviewerCost(usage: Partial<ReviewerUsage>, prices?: typeof EMBER_PRICES): number;
export const LEDGER_HEADER: string;
export function ledgerRow(entry: {
  pr: number | string;
  rounds?: number;
  ciMinutes?: number;
  usage?: Partial<ReviewerUsage>;
  cost?: number;
  openToMergeHours?: number;
}): string;
export function upsertLedger(text: string, row: string): string;
