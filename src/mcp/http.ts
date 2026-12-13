import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../tools/web-fetch";
import { throwIfAborted, withTimeout } from "../utils/async";

export const DEFAULT_MCP_HTTP_TIMEOUT_MS = 30_000;

export async function fetchWithMcpTimeout(
  fetcher: WebFetcher,
  request: WebHttpRequest,
  label: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_MCP_HTTP_TIMEOUT_MS,
): Promise<WebHttpResponse> {
  // Throw before the fetcher is evaluated: a pre-aborted call must start no
  // work and must not orphan the fetcher's already-created promise.
  throwIfAborted(signal);
  // The fetcher gets a linked signal, so a timeout (or a caller abort) cancels
  // the request itself instead of only losing the race against it.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await withTimeout(
      fetcher(request, controller.signal),
      timeoutMs,
      () => {
        controller.abort();
        return new Error(`MCP request timed out after ${timeoutMs} ms while ${label}.`);
      },
      signal,
    );
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function withMcpTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = DEFAULT_MCP_HTTP_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  return withTimeout(
    promise,
    timeoutMs,
    () => new Error(`MCP request timed out after ${timeoutMs} ms while ${label}.`),
    signal,
  );
}
