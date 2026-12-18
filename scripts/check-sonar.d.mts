export function parseAddedLines(diff: string): Map<string, Set<number>>;
export function findingsOnChangedLines(
  results: Array<{ filePath?: string; messages?: Array<{ line?: number; ruleId?: string | null; message?: string; fatal?: boolean }> }>,
  changed: Map<string, Set<number>>,
  cwd?: string,
): Array<{ file: string; line: number; ruleId: string; message: string }>;
export function bareDisables(text: string, filePath: string, lines: Set<number>): Array<{ file: string; line: number; directive: string; raw: string }>;
export function changedLines(cwd: string, base: string): Map<string, Set<number>>;
