export interface ReplayCase {
  pr: number;
  merge: string;
  class: string;
  report: string;
  tests: string[];
  behaviorTests?: string[];
}
export interface Outcome {
  status: Record<string, string>;
  behaviorFailures: string[];
}
export const CASES_FILE: string;
export function loadCases(root?: string): ReplayCase[];
export function outcome(report: unknown): Outcome;
export function behaviorTests(before: Outcome): string[];
export function isFixed(after: Outcome, names: readonly string[]): boolean;
export function summarize(results: Array<{ valid?: boolean; fixed?: boolean; infra?: boolean }>): { cases: number; valid: number; infra: number; fixed: number; rate: number };
export function sandboxArgs(
  box: { dir: string; home: string; hide?: string[]; expose?: string[]; writable?: string[]; path?: string },
  command: string[],
): string[];
export function isInfraFailure(worker: { exit: number | null; timedOut: boolean; log: string }): boolean;
