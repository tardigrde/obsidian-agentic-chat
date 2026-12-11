import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../tools/web-fetch";
import { withTimeout } from "../utils/async";

export const DEFAULT_MCP_HTTP_TIMEOUT_MS = 30_000;

export async function fetchWithMcpTimeout(
  fetcher: WebFetcher,
  request: WebHttpRequest,
  label: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_MCP_HTTP_TIMEOUT_MS,
): Promise<WebHttpResponse> {
  return withMcpTimeout(fetcher(request, signal), label, timeoutMs, signal);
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
