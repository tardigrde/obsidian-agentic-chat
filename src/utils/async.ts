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

export interface RequestContext<T> {
  /** Human label used in the timeout message. */
  label: string;
  timeoutMs: number;
  signal?: AbortSignal;
  run: (signal: AbortSignal) => Promise<T>;
}

/**
 * One bounded outbound request: links the caller's abort signal, enforces a
 * timeout that aborts the work's own signal, and clears both on settle.
 */
export async function request<T>(ctx: RequestContext<T>): Promise<T> {
  if (ctx.signal?.aborted) throw new Error("Aborted.");
  const controller = new AbortController();
  let timer: number | undefined;
  let onCallerAbort: (() => void) | undefined;
  let rejectCaller: ((error: Error) => void) | undefined;
  const callerAbort = ctx.signal
    ? new Promise<never>((_, reject) => {
        rejectCaller = reject;
      })
    : undefined;
  if (ctx.signal) {
    if (ctx.signal.aborted) controller.abort();
    onCallerAbort = () => {
      controller.abort();
      rejectCaller?.(new Error("Aborted."));
    };
    ctx.signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const races: Promise<T>[] = [
    ctx.run(controller.signal).catch((error: unknown) => {
      if (ctx.signal?.aborted) throw new Error("Aborted.");
      throw error;
    }),
    new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        controller.abort();
        reject(new Error(`${ctx.label} timed out after ${ctx.timeoutMs} ms.`));
      }, ctx.timeoutMs);
    }),
  ];
  if (callerAbort) races.push(callerAbort);
  try {
    return await Promise.race(races);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
    if (ctx.signal && onCallerAbort) ctx.signal.removeEventListener("abort", onCallerAbort);
  }
}

/** Decode a percent-encoded userinfo part safely; malformed escapes stay literal. */
export function decodeUserinfoPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Keep `promise` in `pending` until it settles, so a shutdown can wait for it. */
export function trackUntilSettled<T>(pending: Set<Promise<T>>, promise: Promise<T>): void {
  pending.add(promise);
  const done = (): void => {
    pending.delete(promise);
  };
  void promise.then(done, done);
}
