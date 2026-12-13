export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Set an own property without invoking a setter on the prototype (a stored `__proto__` key stays data). */
export function defineOwnValue(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The entries of a stored record this build does not know, kept as own properties. */
export function unknownKeys(source: unknown, known: ReadonlySet<string>): Record<string, unknown> {
  const unknown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(isRecord(source) ? source : {})) {
    if (!known.has(key)) defineOwnValue(unknown, key, value);
  }
  return unknown;
}
