export const REQUIRED: string[];
export function checkState(rollup: unknown[] | null | undefined, name: string): "pass" | "fail" | "pending" | "missing";
export function describePr(pr: Record<string, unknown>): {
  number: number;
  title: string;
  checks: Record<string, string>;
  threads: number;
  autoMerge: boolean;
  next: string;
};
export function formatStatus(prs: Array<Record<string, unknown>>): string;
