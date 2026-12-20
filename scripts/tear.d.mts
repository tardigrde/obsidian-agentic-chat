export const TEAR_DIR: string;
export function selectModels(files: string[], names?: string[]): string[];
export function runsFor(file: string): number;
export function modelPassed(status: number | null, output: string): boolean;
