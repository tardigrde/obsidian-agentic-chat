/**
 * Differences between the requests an old release sent and the requests HEAD
 * sends for the same case (test/acceptance/release-requests.test.ts). A difference is a
 * removed field, a changed value, or an added field; each needs an entry in
 * test/fixtures/request-diff-allowlist.json that names why and where
 * it was decided.
 */
import type { RecordedRequest } from "../../scripts/release-fixtures/requests-core";

export interface RequestDifference {
  /** `requests[0].body.stream`, `requests.length`, ... */
  path: string;
  kind: "removed" | "changed" | "added";
  old: unknown;
  new: unknown;
}

export interface AllowedDifference {
  tag: string;
  /** A case id, or a prefix ending in `*` (for example `openai-compatible-*`). */
  case: string;
  path: string;
  reason: string;
  /** A `src/deprecations.ts` id, or `#<pr number>`. */
  ref: string;
}

function walk(oldValue: unknown, newValue: unknown, path: string, out: RequestDifference[]): void {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
  if (isObject(oldValue) && isObject(newValue) && Array.isArray(oldValue) === Array.isArray(newValue)) {
    const keys = new Set([...Object.keys(oldValue), ...Object.keys(newValue)]);
    for (const key of [...keys].sort()) {
      const child = Array.isArray(oldValue) ? `${path}[${key}]` : path ? `${path}.${key}` : key;
      if (!(key in newValue)) out.push({ path: child, kind: "removed", old: oldValue[key], new: undefined });
      else if (!(key in oldValue)) out.push({ path: child, kind: "added", old: undefined, new: newValue[key] });
      else walk(oldValue[key], newValue[key], child, out);
    }
    return;
  }
  if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) out.push({ path, kind: "changed", old: oldValue, new: newValue });
}

export function diffRequests(oldRequests: readonly RecordedRequest[], newRequests: readonly RecordedRequest[]): RequestDifference[] {
  const out: RequestDifference[] = [];
  if (oldRequests.length !== newRequests.length) {
    out.push({ path: "requests.length", kind: "changed", old: oldRequests.length, new: newRequests.length });
  }
  const shared = Math.min(oldRequests.length, newRequests.length);
  for (let index = 0; index < shared; index += 1) walk(oldRequests[index], newRequests[index], `requests[${index}]`, out);
  return out;
}

export function caseMatches(pattern: string, id: string): boolean {
  return pattern.endsWith("*") ? id.startsWith(pattern.slice(0, -1)) : pattern === id;
}

export function isAllowed(allow: readonly AllowedDifference[], tag: string, caseId: string, difference: RequestDifference): AllowedDifference | undefined {
  return allow.find((entry) => entry.tag === tag && entry.path === difference.path && caseMatches(entry.case, caseId));
}
