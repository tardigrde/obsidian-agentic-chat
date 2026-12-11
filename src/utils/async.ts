/** Throw when an operation has already been cancelled via `signal`. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Aborted.");
}

/**
 * Race `promise` against an optional `AbortSignal`. Rejects with `Error("Aborted.")`
 * as soon as `signal` aborts and removes the listener once settled.
 */
export function withAbortSignal<T>(promise: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(promise);
  throwIfAborted(signal);
  let abortListener: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    abortListener = () => reject(new Error("Aborted."));
    signal.addEventListener("abort", abortListener, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (abortListener) signal.removeEventListener("abort", abortListener);
  });
}

/**
 * Race `promise` against a timer and an optional `AbortSignal`. Both the timer
 * and abort listener are always cleared once settled.
 */
export async function withTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs: number,
  timeoutError: () => Error = () => new Error("Timeout"),
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  let timer: number | undefined;
  let abortListener: (() => void) | undefined;
  const races: Promise<T>[] = [
    Promise.resolve(promise),
    new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(timeoutError()), timeoutMs);
    }),
  ];
  if (signal) {
    races.push(
      new Promise<never>((_, reject) => {
        abortListener = () => reject(new Error("Aborted."));
        signal.addEventListener("abort", abortListener, { once: true });
      }),
    );
  }
  try {
    return await Promise.race(races);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
    if (abortListener && signal) signal.removeEventListener("abort", abortListener);
  }
}
