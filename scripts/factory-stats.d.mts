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
