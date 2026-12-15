export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  kind: string;
}
export function parseVitest(output: string): TestCounts | null;
export function parseMocha(output: string): TestCounts | null;
export function parseCounts(output: string): TestCounts | null;
export function isTsxIpcSandboxFailure(output: string): boolean;
export function isChromedriverSandboxFailure(output: string): boolean;
