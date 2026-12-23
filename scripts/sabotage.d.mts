export interface SabotageEntry {
  id: string;
  claim: string;
  bug: string;
  path: string;
  old: string;
  new: string;
  file: string;
  fix?: string;
}
export interface SabotageResult {
  id: string;
  fix?: string;
  outcome: "caught" | "survived" | "broken";
  fallback?: "full-suite";
}
export const CORPUS_DIR: string;
export const BASELINE_FILE: string;
export function loadCorpus(dir?: string): SabotageEntry[];
export function validateCorpus(entries: Array<Partial<SabotageEntry> & { file: string }>, readSource: (file: string) => string | null): string[];
export function classify(report: unknown): "caught" | "survived" | "broken";
export function failingTests(report: unknown): string[];
export function compareBaseline(results: SabotageResult[], baseline: { caught?: string[] } | undefined): { dropped: string[]; newlyCaught: string[] };
export function selectForPaths<T extends { path: string }>(entries: T[], changedPaths: string[]): T[];
export function summaryLine(results: SabotageResult[]): string;
export function selectShard<T>(entries: T[], shard: string | undefined): T[];
export function selectFixes<T extends { fix?: string }>(entries: T[]): T[];
export function emptyRelatedSet(report: unknown): boolean;
export function workerCount(env?: Record<string, string | undefined>): number;
export function suiteArgs(relatedPath: string | null, out: string, maxWorkers?: number): string[];
export function scratchCopy(root: string): string;
export const SELF_TEST: string;
