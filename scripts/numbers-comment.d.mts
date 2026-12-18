export const NUMBERS_MARKER: string;
export function countsLine(result: unknown): string;
export function buildNumbersComment(input: {
  sha: string;
  jobs: { name: string; result: Record<string, unknown> | null }[];
  witness: { state: string; reason?: string; block?: string } | null;
  runUrl?: string;
  witnessUrl?: string;
}): string;
export function readJobs(dir: string): { name: string; result: Record<string, unknown> | null }[];
export function readWitness(dir: string): { state: string; reason?: string; block?: string } | null;
export function renderFromDir(dir: string, env?: Record<string, string | undefined>): string;
export function publish(input: {
  dir: string;
  env?: Record<string, string | undefined>;
  run?: (args: string[], input?: string) => string;
}): { action: string; id?: number };
export function isNumbersComment(comment: unknown): boolean;
export function isHeadCurrent(input: { repo: string; pr: string | number; sha: string; run?: (args: string[]) => string }): boolean;
export function hasNumbersForHead(comments: unknown[], sha: string): boolean;
export function upsertComment(input: {
  repo: string;
  pr: string | number;
  body: string;
  run?: (args: string[], input?: string) => string;
  comments?: unknown[];
}): { action: string; id?: number };
