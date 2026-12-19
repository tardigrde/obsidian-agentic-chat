/** A minimal HTTP request the web tools issue. */
export interface WebHttpRequest {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  /** Already-serialized request body for POST. */
  body?: string;
}

/** A minimal HTTP response the web tools consume. */
export interface WebHttpResponse {
  status: number;
  /** Raw response body as text. */
  text: string;
  /** Response headers, keyed by lowercased name. */
  headers: Record<string, string>;
}

/** A binary HTTP response, for `download_file`. */
export interface WebBinaryResponse {
  status: number;
  bytes: ArrayBuffer;
  /** Response headers, keyed by lowercased name. */
  headers: Record<string, string>;
  /** The error message when the request itself failed (status 0). */
  errorText?: string;
}

/** Like {@link WebFetcher}, but returns the raw bytes. Injected so tests never hit the network. */
export type WebBinaryFetcher = (request: WebHttpRequest, signal?: AbortSignal) => Promise<WebBinaryResponse>;

/** Issues an HTTP request for the web tools; production wraps Obsidian's `requestUrl`. */
export type WebFetcher = (request: WebHttpRequest, signal?: AbortSignal) => Promise<WebHttpResponse>;
