import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { throwIfAborted, type WebFetcher, type WebHttpRequest, type WebHttpResponse } from "./web-fetch";
import { untrustedToolResult, withScriptData } from "./result";
import { asRecord, isRecord } from "../utils/records";
import { plainTextFromHtml } from "../utils/html-entities";
import { retryTransientStatus } from "../agent/error-classifier";
import { withAbortSignal, withTimeout } from "../utils/async";

/** Supported search backends. Tavily/Brave need an API key; SearXNG needs a URL. */
export type WebSearchProvider = "tavily" | "brave" | "searxng";

export const WEB_SEARCH_PROVIDERS: WebSearchProvider[] = ["tavily", "brave", "searxng"];

export const WEB_SEARCH_PROVIDER_LABELS: Record<WebSearchProvider, string> = {
  tavily: "Tavily (LLM-native, API key)",
  brave: "Brave Search (API key)",
  searxng: "SearXNG (self-hosted, no key)",
};

export interface WebSearchConfig {
  provider: WebSearchProvider;
  /** API key for Tavily/Brave. Unused by SearXNG. */
  apiKey: string;
  /** Base URL of a self-hosted SearXNG instance. Used only by SearXNG. */
  searxngUrl: string;
  /** Default number of results to return. */
  maxResults: number;
  fetcher: WebFetcher;
  /** Waits before each retry of a transient answer (429, 5xx, no answer; U4 #14); tests pass short ones. */
  retryDelaysMs?: readonly number[];
  /** Bound for one send attempt; tests pass a short one. */
  timeoutMs?: number;
}

/** Retry a transient search answer after these waits; a `Retry-After` header replaces the wait, up to 30 s. */
export const SEARCH_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 8_000];
const MAX_RETRY_AFTER_MS = 30_000;
/** Bound one send so a hung provider cannot block the per-provider queue forever. */
const SEARCH_TIMEOUT_MS = 30_000;

class SearchTimeoutError extends Error {}

/** One search at a time per provider; parallel Brave calls drew HTTP 429. */
const providerQueues = new Map<WebSearchProvider, Promise<unknown>>();

function serialized<T>(provider: WebSearchProvider, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = providerQueues.get(provider) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => {
    throwIfAborted(signal);
    return run();
  });
  providerQueues.set(provider, next);
  void next.finally(() => {
    if (providerQueues.get(provider) === next) providerQueues.delete(provider);
  }).catch(() => undefined);
  return withAbortSignal(next, signal);
}

async function fetchSearchOnce(
  config: WebSearchConfig,
  request: WebHttpRequest,
  signal?: AbortSignal,
): Promise<WebHttpResponse> {
  const timeoutMs = config.timeoutMs ?? SEARCH_TIMEOUT_MS;
  throwIfAborted(signal);
  const controller = new AbortController();
  const onCallerAbort = (): void => controller.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  try {
    return await withTimeout(config.fetcher(request, controller.signal), timeoutMs, () => {
      controller.abort();
      return new SearchTimeoutError();
    }, controller.signal);
  } catch (error) {
    if (error instanceof SearchTimeoutError || (controller.signal.aborted && !signal?.aborted)) {
      // Return a transient status so the shared retry loop retries a GET
      // timeout (a paid POST lists 408 as non-retryable in its options).
      return {
        status: 408,
        text: `web_search timed out after ${timeoutMs} ms via ${config.provider}.`,
        headers: {},
      };
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** Hard ceiling so a single call can't pull an unbounded result set. */
const MAX_RESULTS = 10;

interface ProviderAdapter {
  /** Return an error message when the config can't drive this provider, else undefined. */
  validate: (config: WebSearchConfig) => string | undefined;
  buildRequest: (query: string, maxResults: number, config: WebSearchConfig) => WebHttpRequest;
  parse: (body: unknown) => WebSearchResult[];
}

const TAVILY: ProviderAdapter = {
  validate: (config) => (config.apiKey.trim() ? undefined : "web_search: set a Tavily API key in plugin settings."),
  buildRequest: (query, maxResults, config) => ({
    url: "https://api.tavily.com/search",
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, max_results: maxResults, search_depth: "basic" }),
  }),
  parse: (body) => {
    const results = providerResults("tavily", body, (record) => record.results);
    return results.map((item) => {
      const record = asRecord(item);
      return {
        title: asString(record.title),
        url: asString(record.url),
        snippet: asString(record.content),
      };
    });
  },
};

const BRAVE: ProviderAdapter = {
  validate: (config) =>
    config.apiKey.trim() ? undefined : "web_search: set a Brave Search API key in plugin settings.",
  buildRequest: (query, maxResults, config) => {
    const params = new URLSearchParams({ q: query, count: String(maxResults) });
    return {
      url: `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
      method: "GET",
      headers: { Accept: "application/json", "X-Subscription-Token": config.apiKey.trim() },
    };
  },
  parse: (body) => {
    const results = providerResults("brave", body, (record) => asRecord(record.web).results);
    return results.map((item) => {
      const record = asRecord(item);
      return {
        title: asString(record.title),
        url: asString(record.url),
        snippet: asString(record.description),
      };
    });
  },
};

const SEARXNG: ProviderAdapter = {
  validate: (config) =>
    config.searxngUrl.trim() ? undefined : "web_search: set a SearXNG instance URL in plugin settings.",
  buildRequest: (query, maxResults, config) => {
    const base = config.searxngUrl.trim().replace(/\/+$/, "");
    const params = new URLSearchParams({ q: query, format: "json", count: String(maxResults) });
    return { url: `${base}/search?${params.toString()}`, method: "GET", headers: { Accept: "application/json" } };
  },
  parse: (body) => {
    const results = providerResults("searxng", body, (record) => record.results);
    return results.map((item) => {
      const record = asRecord(item);
      return {
        title: asString(record.title),
        url: asString(record.url),
        snippet: asString(record.content),
      };
    });
  },
};

const ADAPTERS: Record<WebSearchProvider, ProviderAdapter> = {
  tavily: TAVILY,
  brave: BRAVE,
  searxng: SEARXNG,
};

const SearchParameters = Type.Object({
  query: Type.String({ description: "search query" }),
  maxResults: Type.Optional(Type.Number({ description: `results (1-${MAX_RESULTS})` })),
});

/**
 * The `web_search` tool: query a configured search backend and return ranked
 * results (title, URL, snippet). Read-only, but it sends the query off-device,
 * so it is only registered when web access is enabled.
 */
export function createWebSearchTool(config: WebSearchConfig): AgentTool<typeof SearchParameters> {
  return {
    name: "web_search",
    label: "Web search",
    description:
      "Search the web and return ranked results (title, URL, snippet). " +
      "Read a result in full via fetch_url. Sends the query off-device; keep URLs to cite.",
    parameters: SearchParameters,
    execute: async (_id, params, signal) => {
      const adapter = ADAPTERS[config.provider];
      const invalid = adapter.validate(config);
      if (invalid) throw new Error(invalid);
      const query = params.query.trim();
      if (!query) throw new Error("web_search: provide a non-empty query.");
      const maxResults = clampResults(params.maxResults ?? config.maxResults);
      throwIfAborted(signal);
      const request = adapter.buildRequest(query, maxResults, config);
      const delays = config.retryDelaysMs ?? SEARCH_RETRY_DELAYS_MS;
      const response = await serialized(
        config.provider,
        () =>
          retryTransientStatus(() => fetchSearchOnce(config, request, signal), {
            delaysMs: delays,
            maxRetryAfterMs: MAX_RETRY_AFTER_MS,
            signal,
            // A paid POST (Tavily) may already be billed when its response is lost
            // (status 0) or times out (408), so it is never replayed on those.
            nonRetryableStatuses: request.method === "POST" ? [0, 408] : [],
          }),
        signal,
      );
      if (response.status === 408 && /timed out/i.test(response.text ?? "")) {
        throw new Error(response.text);
      }
      if (response.status === 0) {
        throw new Error(`web_search failed via ${config.provider}: ${response.text || "network error"}.`);
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`web_search failed via ${config.provider} (HTTP ${response.status}).`);
      }
      const results = adapter
        .parse(parseJsonResponse(config.provider, response.text))
        .filter((result) => result.url)
        .slice(0, maxResults)
        // Providers mark matches with <strong> and escape text: plain text only.
        .map((result) => ({ ...result, title: plainTextFromHtml(result.title), snippet: plainTextFromHtml(result.snippet) }));
      return withScriptData(
        untrustedToolResult(formatResults(query, results), { provider: config.provider, query, count: results.length, results }, "web_search"),
        { query, results },
      );
    },
  };
}

function formatResults(query: string, results: WebSearchResult[]): string {
  if (results.length === 0) return `No web results for "${query}".`;
  const lines = results.map((result, index) => {
    const title = result.title || result.url;
    const snippet = result.snippet ? `\n   ${result.snippet}` : "";
    return `${index + 1}. ${title}\n   ${result.url}${snippet}`;
  });
  return [`Web results for "${query}":`, "", ...lines].join("\n");
}

function clampResults(requested: number): number {
  if (!Number.isFinite(requested) || requested < 1) return 1;
  return Math.min(Math.floor(requested), MAX_RESULTS);
}

function parseJsonResponse(provider: WebSearchProvider, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw malformedResponse(provider, "not valid JSON");
  }
}

function malformedResponse(provider: WebSearchProvider, reason: string): Error {
  return new Error(`web_search failed via ${provider}: malformed response (${reason}).`);
}

function providerResults(
  provider: WebSearchProvider,
  body: unknown,
  select: (record: Record<string, unknown>) => unknown,
): unknown[] {
  if (!isRecord(body)) throw malformedResponse(provider, "expected a JSON object");
  const reason = providerErrorReason(body);
  if (reason) throw new Error(`web_search failed via ${provider}: ${reason}.`);
  const results = select(body);
  if (!Array.isArray(results)) throw malformedResponse(provider, "missing results list");
  return results;
}

function providerErrorReason(record: Record<string, unknown>): string | undefined {
  const error = record.error;
  if (typeof error === "string" && shortReason(error)) return shortReason(error);
  if (isRecord(error)) {
    const message = asString(error.message) || asString(error.detail) || asString(error.error);
    if (shortReason(message)) return shortReason(message);
  }
  if (error !== undefined && error !== null && error !== false && error !== "") return "provider reported an error";
  if (record.status === "error") {
    const message = asString(record.message);
    return shortReason(message) || "provider reported an error";
  }
  const detail = record.detail;
  if (typeof detail === "string" && shortReason(detail)) return shortReason(detail);
  if (isRecord(detail)) {
    const message = asString(detail.error) || asString(detail.message);
    if (shortReason(message)) return shortReason(message);
  }
  return undefined;
}

function shortReason(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}...` : trimmed;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
