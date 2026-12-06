export const STATUS_CONTEXT: string;
export const REVIEWER_PREFIX: string;
export function inlineComments(review: unknown): Array<{ path: string; line: number; side: "RIGHT"; body: string }>;
export function reusableVerdict(comments: Array<{ user?: { login?: string }; body?: string }>, patch: string | null): { body?: string } | undefined;
export function statusForVerdict(text: string): { state: "success" | "failure" | "error"; description: string };
export function agentEnv(input: { home: string; pathEnv: string; port: string | number; token: string; permissions: unknown }): Record<string, string>;
export const FAILURES: Record<string, string>;
export function failureComment(kind: string): string;
export function fallbackLines(review: unknown): string;
