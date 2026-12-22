import type { Availability } from "../experiments";

/**
 * Whether scripts can run here. No Obsidian import: the worker runs the same
 * global check on start. The list is what the engine needs for a basic
 * program (probe P0-3); `crypto.randomUUID` exists only in a secure context.
 */
const ENGINE_GLOBALS: ReadonlyArray<readonly [string, (scope: Record<string, unknown>) => boolean]> = [
  ["Promise.withResolvers", (scope) => typeof (scope.Promise as { withResolvers?: unknown } | undefined)?.withResolvers === "function"],
  ["crypto.randomUUID", (scope) => typeof (scope.crypto as { randomUUID?: unknown } | undefined)?.randomUUID === "function"],
  ["performance.now", (scope) => typeof (scope.performance as { now?: unknown } | undefined)?.now === "function"],
  ["setTimeout", (scope) => typeof scope.setTimeout === "function"],
  ["TextEncoder", (scope) => typeof scope.TextEncoder === "function"],
  ["TextDecoder", (scope) => typeof scope.TextDecoder === "function"],
  ["structuredClone", (scope) => typeof scope.structuredClone === "function"],
  ["a secure context", (scope) => scope.isSecureContext === true],
];

/** The engine globals this scope lacks, by name. */
export function missingEngineGlobals(scope: object): string[] {
  const record = scope as Record<string, unknown>;
  return ENGINE_GLOBALS.filter(([, present]) => !present(record)).map(([name]) => name);
}

export function codemodeAvailability(scope: object = window): Availability {
  const record = scope as Record<string, unknown>;
  if (typeof record.Worker !== "function") return { available: false, reason: "this app has no Web Worker." };
  if (typeof (record.URL as { createObjectURL?: unknown } | undefined)?.createObjectURL !== "function" || typeof record.Blob !== "function") {
    return { available: false, reason: "this app cannot start a worker from plugin code." };
  }
  const missing = missingEngineGlobals(scope);
  return missing.length > 0 ? { available: false, reason: `this app lacks ${missing.join(", ")}.` } : { available: true };
}
