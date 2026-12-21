import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { createObsidianFetcher, type WebFetcher } from "../tools/web-fetch";
import { NO_API_KEY_PLACEHOLDER } from "../constants";
import { withTimeout } from "../utils/async";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_LIST_TIMEOUT_MS = 30_000;

export interface OpenRouterModelInfo {
  id: string;
  name: string;
  contextLength: number | null;
  supportsTools: boolean;
  supportsReasoning?: boolean;
}

export class ModelListError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "ModelListError";
  }
}

export interface ModelListFetchOptions {
  fetcher?: WebFetcher;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Cancels the request (a newer /model supersedes this one). */
  signal?: AbortSignal;
}

class RequestTimeoutError extends Error {}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

function webFetcherFromFetch(fetchImpl: typeof fetch): WebFetcher {
  return async (request, signal) => {
    const response = await fetchImpl(request.url, { headers: request.headers, signal });
    // Support test doubles that mock only `response.json()` without `response.text()`.
    const text =
      typeof response.text === "function"
        ? await response.text()
        : typeof response.json === "function"
          ? JSON.stringify(await response.json()) ?? ""
          : "";
    return { status: response.status, text, headers: {} };
  };
}

/**
 * Fetch the live OpenRouter catalog for the model browser. The privacy filters
 * mirror the active routing so the browser never offers a model the routing
 * can't reach (which would 404 at request time): `zdr: true` restricts to
 * zero-data-retention endpoints and `denyDataCollection: true` restricts to
 * providers with a `deny` data policy.
 */
export async function listOpenRouterModels(
  apiKey: string,
  options?: {
    baseUrl?: string;
    fetcher?: WebFetcher;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
    zdr?: boolean;
    denyDataCollection?: boolean;
  },
): Promise<OpenRouterModelInfo[]> {
  const baseUrl = (options?.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/$/, "");
  const query = new URLSearchParams();
  if (options?.zdr) query.set("zdr", "true");
  if (options?.denyDataCollection) query.set("data_collection", "deny");
  const suffix = query.toString();
  const queryPart = suffix ? `?${suffix}` : "";
  return fetchModelListCatalog(`${baseUrl}/models${queryPart}`, apiKey, options);
}

/**
 * Fetch and normalize an OpenAI-style `/models` catalog through the shared
 * {@link WebFetcher} boundary (defaulting to Obsidian's `requestUrl`) and `withTimeout`.
 */
export async function fetchModelListCatalog(
  url: string,
  apiKey: string,
  options?: ModelListFetchOptions,
): Promise<OpenRouterModelInfo[]> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
  const fetcher = options?.fetcher ?? (options?.fetchImpl ? webFetcherFromFetch(options.fetchImpl) : createObsidianFetcher());
  const controller = new AbortController();
  const callerSignal = options?.signal;
  const onCallerAbort = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  let status: number;
  let text: string;
  try {
    const response = await withTimeout(
      fetcher({ url, method: "GET", headers: apiKey === NO_API_KEY_PLACEHOLDER ? {} : { Authorization: `Bearer ${apiKey}` } }, controller.signal),
      timeoutMs,
      () => {
        controller.abort();
        return new RequestTimeoutError();
      },
      callerSignal,
    );
    status = response.status;
    text = response.text;
  } catch (error) {
    if (callerSignal?.aborted) throw new ModelListError("Listing models was cancelled.", 408);
    if (error instanceof RequestTimeoutError || isAbortError(error)) {
      throw new ModelListError("Timed out while listing models.", 408);
    }
    throw new ModelListError(`Failed to list models: ${(error as Error).message}`);
  } finally {
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
  if (status === 0) {
    throw new ModelListError(`Failed to list models: ${text || "network error"}`);
  }
  if (status < 200 || status >= 300) {
    throw new ModelListError(`Failed to list models (status ${status}).`, status);
  }
  let payload: unknown;
  try {
    payload = text ? (JSON.parse(text) as unknown) : undefined;
  } catch (error) {
    throw new ModelListError(`Failed to list models: ${(error as Error).message}`);
  }
  return (parseModelsPayload(payload) ?? []).map((model) => ({
    id: model.id,
    name: model.name,
    contextLength: model.contextLength,
    supportsTools: model.supportsTools,
    supportsReasoning: model.supportsReasoning,
  }));
}

/** Normalized model fields from one OpenRouter-style `/models` payload. */
export interface ParsedModel {
  id: string;
  name: string;
  contextLength: number | null;
  maxCompletionTokens: number;
  pricing: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  supportsTools: boolean;
  /** Catalog feature flag used by the model browser. */
  supportsReasoning: boolean;
  /** Pricing-cache heuristic: reasoning metadata or an explicit parameter. */
  reasoningMetadata: boolean;
  thinkingLevelMap: Record<ThinkingLevel, string | null> | null;
  /** Catalog `reasoning.default_effort` word, for the effort label only (#593 B10). */
  defaultEffort: string | null;
  /** Catalog `reasoning.mandatory`: the model refuses a request that turns reasoning off. */
  mandatoryReasoning?: true;
  /** `architecture.input_modalities` (for example `["text", "image"]`); empty when unknown. */
  inputModalities: string[];
}

interface ModelListItem {
  id: string;
  name?: string;
  context_length?: number;
  supported_parameters?: string[];
  supports_reasoning?: boolean;
  reasoning?: { supported_efforts?: string[] | null; default_effort?: string; mandatory?: boolean } | null;
  pricing?: Record<string, string>;
  top_provider?: Record<string, unknown>;
  architecture?: { input_modalities?: unknown } | null;
  maxTokens?: number;
}

/**
 * Parse one `/models` response body. Returns `null` when the body itself is
 * malformed (or no row is valid); returns `[]` when it has no model list. Both callers treat `null`
 * the same way they treated a failed shape check before this helper existed.
 */
export function parseModelsPayload(data: unknown): ParsedModel[] | null {
  if (typeof data !== "object" || data === null) return null;
  if (!("data" in data) || data.data === undefined) return [];
  const rows = data.data;
  if (!Array.isArray(rows)) return null;
  // One bad row does not discard the catalog; a body with only bad rows is malformed.
  const valid = rows.filter(isModelListItem);
  return rows.length > 0 && valid.length === 0 ? null : valid.map(parseModel);
}

function isModelListItem(value: unknown): value is ModelListItem {
  if (typeof value !== "object" || value === null) return false;
  const model = value as Record<string, unknown>;
  // A null optional field reads as absent, like the object fields below
  // (`typeof null === "object"`); only a bad `id` discards the row.
  return (
    typeof model.id === "string" &&
    (!("name" in model) || model.name === undefined || model.name === null || typeof model.name === "string") &&
    (!("context_length" in model) ||
      model.context_length === undefined ||
      model.context_length === null ||
      typeof model.context_length === "number") &&
    (!("supported_parameters" in model) ||
      model.supported_parameters === undefined ||
      model.supported_parameters === null ||
      (Array.isArray(model.supported_parameters) &&
        model.supported_parameters.every((parameter: unknown) => typeof parameter === "string"))) &&
    (!("supports_reasoning" in model) ||
      model.supports_reasoning === undefined ||
      model.supports_reasoning === null ||
      typeof model.supports_reasoning === "boolean") &&
    (!("reasoning" in model) || model.reasoning === undefined || typeof model.reasoning === "object") &&
    (!("pricing" in model) || model.pricing === undefined || typeof model.pricing === "object") &&
    (!("top_provider" in model) || model.top_provider === undefined || typeof model.top_provider === "object") &&
    (!("architecture" in model) || model.architecture === undefined || typeof model.architecture === "object") &&
    (!("maxTokens" in model) || model.maxTokens === undefined || model.maxTokens === null || typeof model.maxTokens === "number")
  );
}

function parseModel(model: ModelListItem): ParsedModel {
  const id = model.id;
  const supportedParameters = model.supported_parameters ?? [];
  const reasoning = model.reasoning && typeof model.reasoning === "object" ? model.reasoning : undefined;
  return {
    id,
    name: typeof model.name === "string" ? model.name : id,
    contextLength: typeof model.context_length === "number" ? model.context_length : null,
    maxCompletionTokens: maxCompletionTokens(model),
    pricing: {
      input: parsePrice(model.pricing?.prompt),
      output: parsePrice(model.pricing?.completion),
      cacheRead: parsePrice(model.pricing?.input_cache_read),
      cacheWrite: parsePrice(model.pricing?.input_cache_write),
    },
    supportsTools: supportedParameters.includes("tools"),
    supportsReasoning: modelSupportsReasoning(model),
    reasoningMetadata: Boolean(reasoning) || supportedParameters.includes("reasoning"),
    thinkingLevelMap: buildThinkingLevelMap(reasoning),
    defaultEffort: typeof reasoning?.default_effort === "string" ? reasoning.default_effort : null,
    ...(reasoning?.mandatory === true ? { mandatoryReasoning: true as const } : {}),
    inputModalities: inputModalities(model),
  };
}

function inputModalities(model: ModelListItem): string[] {
  const raw = model.architecture?.input_modalities;
  return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : [];
}

function maxCompletionTokens(model: ModelListItem): number {
  if (typeof model.top_provider?.max_completion_tokens === "number") {
    return model.top_provider.max_completion_tokens;
  }
  return typeof model.maxTokens === "number" ? model.maxTokens : 0;
}

function modelSupportsReasoning(model: ModelListItem): boolean {
  if (typeof model.supports_reasoning === "boolean") return model.supports_reasoning;
  if (model.reasoning && typeof model.reasoning === "object") return true;
  return (model.supported_parameters ?? []).includes("reasoning");
}

function parsePrice(value: string | undefined): number {
  if (!value) return 0;
  const raw = parseFloat(value);
  const scaled = Math.round(raw * 1_000_000 * 100) / 100;
  // A negative or overflowing catalog price is no price, like a non-numeric one.
  return raw >= 0 && Number.isFinite(scaled) ? scaled : 0;
}

function buildThinkingLevelMap(
  reasoning: Record<string, unknown> | undefined,
): Record<ThinkingLevel, string | null> | null {
  if (!reasoning) return null;
  const supportedEfforts = reasoning.supported_efforts;
  if (!Array.isArray(supportedEfforts)) return null;
  const map: Partial<Record<ThinkingLevel, string | null>> = {};
  for (const effort of supportedEfforts) {
    if (typeof effort !== "string") continue;
    const level = effort.toLowerCase();
    // `none` turns reasoning off; it is what the `off` choice sends.
    if (level === "none") map.off = effort;
    else if (["minimal", "low", "medium", "high", "xhigh", "max"].includes(level)) map[level as ThinkingLevel] = effort;
  }
  if (Object.keys(map).length === 0) return null;
  return map as Record<ThinkingLevel, string | null>;
}
