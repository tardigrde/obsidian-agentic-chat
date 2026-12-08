export function findingErrors(file: string, data: { findings?: Array<Record<string, unknown>> }, readFile: (file: string) => string | null): string[];
export function runCheck(root?: string): string[];
