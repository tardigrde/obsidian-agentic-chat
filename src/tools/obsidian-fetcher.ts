import { requestUrl } from "obsidian";
import { errorMessage } from "../utils/errors";
import { throwIfAborted, request, withAbortSignal } from "../utils/async";
import type { WebBinaryFetcher, WebFetcher } from "./web-http";

/** A web fetch waits at most this long for one request (product decision). */
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
/** A download waits at most this long (product decision). */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && /aborted/i.test(error.message);
}

/** Production binary fetcher over Obsidian's `requestUrl` (mobile-safe; no Node API). */
export function createObsidianBinaryFetcher(timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS): WebBinaryFetcher {
  return async (httpRequest, signal) => {
    throwIfAborted(signal);
    try {
      const response = await request({
        label: "download_file",
        timeoutMs,
        signal,
        run: (requestSignal) =>
          withAbortSignal(
            requestUrl({ url: httpRequest.url, method: httpRequest.method ?? "GET", headers: httpRequest.headers, throw: false }),
            requestSignal,
          ),
      });
      throwIfAborted(signal);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers ?? {})) headers[key.toLowerCase()] = String(value);
      return { status: response.status, bytes: response.arrayBuffer ?? new ArrayBuffer(0), headers };
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      return { status: 0, bytes: new ArrayBuffer(0), headers: {}, errorText: errorMessage(error) };
    }
  };
}

/** Production fetcher over Obsidian's `requestUrl`. */
export function createObsidianFetcher(timeoutMs = DEFAULT_FETCH_TIMEOUT_MS): WebFetcher {
  return async (httpRequest, signal) => {
    throwIfAborted(signal);
    try {
      const response = await request({
        label: "Request",
        timeoutMs,
        signal,
        run: (requestSignal) =>
          withAbortSignal(
            requestUrl({
              url: httpRequest.url,
              method: httpRequest.method ?? "GET",
              headers: httpRequest.headers,
              body: httpRequest.body,
              // Handle non-2xx ourselves so a 404/500 becomes a tool error the model
              // can read, not an exception that aborts the turn.
              throw: false,
            }),
            requestSignal,
          ),
      });
      throwIfAborted(signal);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers ?? {})) {
        headers[key.toLowerCase()] = String(value);
      }
      return { status: response.status, text: response.text, headers };
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      // Offline / DNS failure / TLS error: surface as status 0 with the message
      // so the tool reports a clean error instead of crashing the agent turn.
      return { status: 0, text: errorMessage(error), headers: {} };
    }
  };
}
