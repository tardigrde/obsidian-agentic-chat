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
export function upsertComment(input: {
  repo: string;
  pr: string | number;
  body: string;
  run?: (args: string[], input?: string) => string;
}): { action: string; id?: number };
