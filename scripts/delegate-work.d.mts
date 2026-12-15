export function auditWorktree(options: { main: string; dir: string; scope: "product" | "tooling" }): { changed: string[]; flagged: string[] };
export function mountable(dir: string, scope: "product" | "tooling"): string[];
export function timeoutMs(value: string | undefined): number;
export function checkWorktree(main: string, dir: string): void;
export function specialFiles(dir: string, seen?: Set<string>): string[];
export function probe(main: string, dir: string): number;
