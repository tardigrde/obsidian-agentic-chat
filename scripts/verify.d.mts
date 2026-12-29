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
export interface StepResult {
  label: string;
  code: number;
  timedOut: boolean;
  expectTests: boolean;
  output: string;
  timeoutMs?: number;
}
export function stepStatus(result: StepResult): "PASS" | "FAIL" | "TIMEOUT";
export function detailFor(result: StepResult, status: "PASS" | "FAIL" | "TIMEOUT"): string;
export function isTsxIpcSandboxFailure(output: string): boolean;
export function isChromedriverSandboxFailure(output: string): boolean;
