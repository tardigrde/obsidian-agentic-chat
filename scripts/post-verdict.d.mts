export const STATUS_CONTEXT: string;
export const REVIEWER_PREFIX: string;
export const FAILURES: Record<string, string>;
export function failureComment(kind: string): string;
export function makesAccessMorePermissive(finding: { title?: string; problem?: string }): boolean;
export function reviewFromFindings(data: unknown): {
  failure?: string;
  review?: { behaviorChange: string; witness: string; findings: Array<Record<string, unknown>> };
};
export function reusableVerdict(comments: Array<{ user?: { login?: string }; body?: string }>, patch: string | null): { body?: string } | undefined;
export function statusForVerdict(text: string): { state: "success" | "failure" | "error"; description: string };
