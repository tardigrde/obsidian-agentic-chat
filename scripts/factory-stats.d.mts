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
