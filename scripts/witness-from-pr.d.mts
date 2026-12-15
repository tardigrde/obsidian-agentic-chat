export interface WitnessSpec {
  kind: "test" | "removal";
  testFile: string | null;
  sources: string[];
  gone: string[];
  absent: string[];
  errors: string[];
}

export type WitnessDecision =
  | { action: "run"; spec: WitnessSpec }
  | { action: "removal"; spec: WitnessSpec }
  | { action: "computed"; tests: string[]; sources: string[] }
  | { action: "refactor"; reason: string }
  | { action: "skip"; reason: string }
  | { action: "fail"; reason: string; spec?: WitnessSpec };

export interface RemovalResult {
  verdict: "PASS" | "FAIL";
  results: Array<{ check: string; ok: boolean; detail: string }>;
}

export interface RefactorResult {
  verdict: "PASS" | "FAIL";
  route: "tests-unchanged" | "bundle-identical" | "bundle-changed" | "outside-scope";
  reason: string;
}

export function formatWitnessBlock(input: { testFile: string; sources: readonly string[] }): string;
export function upsertWitnessBlock(body: string | null | undefined, block: string): string;
export function extractWitnessBlocks(body: string | null | undefined): string[];
export function extractWitnessBlock(body: string | null | undefined): string | null;
export function parseWitnessBlock(block: string | null | undefined): WitnessSpec;
export function validateWitnessSpec(spec: WitnessSpec, root?: string, changedFiles?: string[]): string[];
export function witnessDecision(input: {
  body?: string | null;
  labels?: string[];
  root?: string;
  changedFiles?: string[];
}): WitnessDecision;
export function checkRemoval(input: { base: string; spec: WitnessSpec; cwd?: string }): RemovalResult;
export function checkRefactor(input: { base: string; cwd?: string; bundle?: (dir: string) => string }): RefactorResult;
export function computedTests(changedFiles: string[], root?: string): string[];
export function proveComputed(input: { tests: string[]; sources: string[]; run: (test: string, sources: string[]) => number }): { ok: boolean; test?: string; sources?: string[]; tried: string[] };
export function guarded(job: () => void, dir?: string): void;
export function recordCrash(error: unknown, dir?: string): void;
export function recordWitness(state: string, reason: string, block?: string, dir?: string): void;
