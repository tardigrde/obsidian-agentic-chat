export function auditWorktree(options: { main: string; dir: string; scope: "product" | "tooling" }): { changed: string[]; flagged: string[] };
export function probe(main: string, dir: string): number;
