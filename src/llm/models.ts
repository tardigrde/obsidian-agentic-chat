import { THINKING_CHOICE_ORDER, THINKING_LEVEL_ORDER, type ThinkingChoice } from "../constants";
import { type Model, type OpenRouterRouting, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { requestUrl } from "obsidian";
import { FALLBACK_LEVELS, mergeCapabilities, type CapabilityAnswer, type CapabilitySource, type ModelCapabilities } from "./capabilities";
import { gatewayCapabilities, rejectedFields } from "./capability-store";
import { findCatalogModel, type CompactModelInfo } from "./pricing-cache";
import { parseModelsPayload } from "./model-catalog";
import { withTimeout } from "../utils/async";
export { initPricingCache } from "./pricing-cache";

/** Canonical reasoning-effort ladder, lowest → highest, in UI order. */
export { THINKING_LEVEL_ORDER };

/**
 * The choices the picker offers for a model, in order: `default`, then `off`
 * when the model can turn reasoning off, then its effort levels. A model that
 * does not reason offers only `off`.
 */
export function thinkingChoices(config: ModelConfig): ThinkingChoice[] {
  const support = thinkingSupport(config.provider, modelCapabilities(config));
  if (!support.reasoning) return ["off"];
  return ["default", ...(support.offValue ? (["off"] as const) : []), ...support.levels];
}

/**
 * Clamp a stored choice to one the model offers: the choice itself, else the
 * highest offered level at or below it, else `default` (or `off` for a model
 * that does not reason). Never sends a level the model would reject; the
 * stored setting is never rewritten.
 */
export function clampThinkingChoice(requested: ThinkingChoice, offered: readonly ThinkingChoice[]): ThinkingChoice {
  if (offered.includes(requested)) return requested;
  const fallback = offered.includes("default") ? "default" : (offered[0] ?? "off");
  if (requested === "default" || requested === "off") return fallback;
  for (let index = THINKING_CHOICE_ORDER.indexOf(requested); index >= 0; index -= 1) {
    const candidate = THINKING_CHOICE_ORDER[index];
    if (candidate === "off" || candidate === "default") break;
    if (offered.includes(candidate)) return candidate;
  }
  return fallback;
}

/**
 * One turn's model and thinking, from the stored choice: the choice clamped to
 * what the model offers, the model built for it, and the level the agent loop
 * runs at. Parent turns, subagents, and compaction all go through here.
 */
export function resolveTurnModel(
  config: ModelConfig,
  stored: ThinkingChoice,
): { model: Model<"openai-completions">; choice: ThinkingChoice; level: ThinkingLevel } {
  const choice = clampThinkingChoice(stored, thinkingChoices(config));
  return { model: buildModel(config, choice), choice, level: agentThinkingLevel(choice) };
}

/** The level the agent loop runs at: `default` and `off` both request no effort; the model's map tells them apart. */
export function agentThinkingLevel(choice: ThinkingChoice): ThinkingLevel {
  return choice === "default" ? "off" : choice;
}

/** What the choice resolves to for one model, for the effort knob label: "default (high)". */
export function thinkingChoiceLabel(config: ModelConfig, choice: ThinkingChoice): string {
  if (choice !== "default") return choice;
  const defaultLevel = thinkingSupport(config.provider, modelCapabilities(config)).defaultLevel;
  return defaultLevel ? `default (${defaultLevel})` : "default";
}

interface ThinkingSupport {
  reasoning: boolean;
  /** Effort levels to offer, lowest first. */
  levels: ThinkingLevel[];
  /** The request value that turns reasoning off; absent when the model cannot. */
  offValue?: string;
  /** The word to send per level, as the source lists it. */
  values: Partial<Record<ThinkingLevel, string>>;
  defaultLevel?: ThinkingLevel;
}

function thinkingSupport(provider: ProviderId, capabilities: ModelCapabilities): ThinkingSupport {
  if (capabilities.reasoning === "no") return { reasoning: false, levels: [], values: {} };
  // A source that knows only "can turn off" (on/off, no levels) offers Default and Off, never invented levels.
  const levels = capabilities.levels?.length ? capabilities.levels : capabilities.canDisable === true ? [] : unknownLevels(provider);
  // OpenRouter normalizes `none` for every model; elsewhere only a source that lists it.
  const canDisable = provider === "openrouter" || capabilities.canDisable === true;
  const values = capabilities.values ?? {};
  return {
    reasoning: true,
    levels,
    values,
    ...(canDisable ? { offValue: values.off ?? "none" } : {}),
    ...(capabilities.defaultLevel && levels.includes(capabilities.defaultLevel) ? { defaultLevel: capabilities.defaultLevel } : {}),
  };
}

/**
 * Levels for a model no source lists levels for. OpenRouter normalizes every
 * effort for every model, so it keeps the whole ladder; elsewhere only the set
 * every effort-aware backend accepts.
 */
function unknownLevels(provider: ProviderId): ThinkingLevel[] {
  return provider === "openrouter" ? THINKING_LEVEL_ORDER.filter((level) => level !== "off") : [...FALLBACK_LEVELS];
}

/**
 * Explicit map for every level: listed ones send their own name, the rest are
 * unsupported (`null`). `off` sends the disable value only for the `off`
 * choice; for `default` it is `null`, so the request names no effort at all.
 */
function thinkingLevelMap(support: ThinkingSupport, choice: ThinkingChoice): ThinkingLevelMap {
  const map: ThinkingLevelMap = { off: choice === "off" && support.offValue ? support.offValue : null };
  for (const level of THINKING_LEVEL_ORDER) {
    if (level !== "off") map[level] = support.levels.includes(level) ? (support.values[level] ?? level) : null;
  }
  return map;
}

/** Provider routing constraints enforced on every OpenRouter request. */
export interface PrivacySettings {
  /** Only route to providers that do not store or train on prompts (`data_collection: "deny"`). */
  denyDataCollection: boolean;
  /** Only route to Zero Data Retention endpoints (`zdr: true`). Strictest option. */
  requireZDR: boolean;
  /** Allow OpenRouter to fall back to other policy-compliant providers. */
  allowFallbacks: boolean;
}

export type ProviderId = "openrouter" | "ollama" | "openai-compatible";

/** Every provider id, in canonical order. */
export const PROVIDERS: ProviderId[] = ["openrouter", "ollama", "openai-compatible"];

/**
 * Heal an unknown persisted provider id to the fallback (OpenRouter by default).
 */
export function healProviderId(value: unknown, fallback: ProviderId = "openrouter"): ProviderId {
  return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value)
    ? (value as ProviderId)
    : fallback;
}

export interface ModelConfig {
  provider: ProviderId;
  /** OpenRouter model id, Ollama tag, or OpenAI-compatible model id. */
  modelId: string;
  privacy: PrivacySettings;
  /** Base URL of the local Ollama server (OpenAI-compatible endpoint is `${baseUrl}/v1`). */
  ollamaBaseUrl: string;
  /** Base URL whose `/chat/completions` endpoint follows the OpenAI chat completions API. */
  openaiCompatibleBaseUrl: string;
  /** Context-window override for OpenAI-compatible (0 = auto-detect / unknown). */
  openaiCompatibleContextWindow?: number;
}

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";
export const DEFAULT_OPENAI_COMPATIBLE_BASE_URL = "http://localhost:3000/api";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;

/**
 * Everything known about the configured model, first answer per field wins:
 * the settings override, the user's own gateway (probed in the background),
 * the OpenRouter catalog, then unknown.
 */
export function modelCapabilities(config: ModelConfig): ModelCapabilities {
  const answers: Array<{ source: CapabilitySource; answer: CapabilityAnswer | undefined }> = [];
  if (config.provider === "openai-compatible") {
    const override = config.openaiCompatibleContextWindow ?? 0;
    if (override > 0) answers.push({ source: "settings", answer: { contextWindow: override } });
    const gateway = gatewayCapabilities("openai-compatible", normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl), config.modelId);
    if (gateway) answers.push(...answersFrom(gateway));
  }
  if (config.provider === "ollama") {
    const gateway = gatewayCapabilities("ollama", normalizeBaseUrl(config.ollamaBaseUrl, DEFAULT_OLLAMA_BASE_URL), config.modelId);
    if (gateway) answers.push(...answersFrom(gateway));
    return mergeCapabilities(answers);
  }
  const match = findCatalogModel(config.provider, config.modelId);
  if (match) {
    const answer = catalogAnswer(match.info);
    // A gateway serves the model its own way: its output cap and image
    // support come only from the gateway itself.
    if (config.provider === "openai-compatible") {
      delete answer.maxOutput;
      delete answer.image;
    }
    answers.push({ source: match.exact ? "OpenRouter catalog" : "OpenRouter catalog (guessed by name)", answer });
  }
  return mergeCapabilities(answers);
}

/** Split a merged record back into per-source answers, so a later merge keeps each field's source. */
function answersFrom(capabilities: ModelCapabilities): Array<{ source: CapabilitySource; answer: CapabilityAnswer }> {
  const bySource = new Map<CapabilitySource, CapabilityAnswer>();
  const take = (source: CapabilitySource | undefined): CapabilityAnswer | undefined => {
    if (!source) return undefined;
    const answer = bySource.get(source) ?? {};
    bySource.set(source, answer);
    return answer;
  };
  const reasoning = take(capabilities.sources.reasoning);
  if (reasoning) reasoning.reasoning = capabilities.reasoning;
  const levels = take(capabilities.sources.levels);
  if (levels) {
    Object.assign(levels, { levels: capabilities.levels, canDisable: capabilities.canDisable, defaultLevel: capabilities.defaultLevel });
    if (capabilities.values) levels.values = capabilities.values;
  }
  const context = take(capabilities.sources.contextWindow);
  if (context) context.contextWindow = capabilities.contextWindow;
  const output = take(capabilities.sources.maxOutput);
  if (output) output.maxOutput = capabilities.maxOutput;
  const image = take(capabilities.sources.image);
  if (image) image.image = capabilities.image;
  const price = take(capabilities.sources.price);
  if (price) price.price = capabilities.price;
  return [...bySource].map(([source, answer]) => ({ source, answer }));
}

/** The catalog's own wire words ("High", "none"), so OpenRouter gets them as before. */
function catalogValues(map: CompactModelInfo["tlm"]): Partial<Record<ThinkingLevel, string>> {
  const values: Partial<Record<ThinkingLevel, string>> = {};
  for (const level of THINKING_LEVEL_ORDER) {
    const word = map?.[level];
    if (typeof word === "string" && word !== (level === "off" ? "none" : level)) values[level] = word;
  }
  return values;
}

function catalogAnswer(info: CompactModelInfo): CapabilityAnswer {
  const map = info.tlm;
  const levels = map ? THINKING_LEVEL_ORDER.filter((level) => level !== "off" && typeof map[level] === "string") : undefined;
  const deWord = typeof info.de === "string" ? info.de.toLowerCase() : undefined;
  const defaultLevel = deWord ? levels?.find((level) => level === deWord) : undefined;
  return {
    reasoning: info.re === 1 ? "yes" : "no",
    ...(levels?.length ? { levels, canDisable: typeof map?.off === "string", values: catalogValues(map) } : {}),
    ...(defaultLevel ? { defaultLevel } : {}),
    contextWindow: info.c,
    maxOutput: info.m,
    ...(info.im !== undefined ? { image: info.im === 1 } : {}),
    price: { input: info.pi, output: info.po, cacheRead: info.pr, cacheWrite: info.pw },
  };
}

/**
 * Build the pi-ai model the agent streams through, for one thinking choice.
 * The choice decides what `off` sends: nothing for `default`, the model's
 * disable value for `off`.
 */
export function buildModel(config: ModelConfig, choice: ThinkingChoice = "default"): Model<"openai-completions"> {
  const capabilities = modelCapabilities(config);
  const support = thinkingSupport(config.provider, capabilities);
  const base = {
    id: config.modelId,
    name: config.modelId,
    api: "openai-completions" as const,
    reasoning: support.reasoning,
    ...(support.reasoning ? { thinkingLevelMap: thinkingLevelMap(support, choice) } : {}),
    // A known text-only model says so; otherwise allow images and let the
    // provider answer when it cannot read them (U4 #6).
    input: capabilities.image === false ? (["text"] as Array<"text" | "image">) : (["text", "image"] as Array<"text" | "image">),
    cost: capabilities.price ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (config.provider === "openrouter") {
    const model: Model<"openai-completions"> = {
      ...base,
      provider: "openrouter",
      baseUrl: OPENROUTER_BASE_URL,
      contextWindow: capabilities.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: capabilities.maxOutput ?? DEFAULT_MAX_TOKENS,
    };
    model.compat = { openRouterRouting: buildOpenRouterRouting(config.privacy) };
    return model;
  }
  const baseUrl =
    config.provider === "ollama"
      ? `${normalizeBaseUrl(config.ollamaBaseUrl, DEFAULT_OLLAMA_BASE_URL)}/v1`
      : normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl);
  const rejected = rejectedFields(config.provider, baseUrl, config.modelId);
  return {
    ...base,
    provider: config.provider,
    baseUrl,
    // Local inference is free; pi-ai computes cost from these per-million rates.
    cost: config.provider === "ollama" ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : base.cost,
    // Ollama keeps its old guess; a gateway's unknown context (0) turns compaction off.
    contextWindow: capabilities.contextWindow ?? (config.provider === "ollama" ? DEFAULT_CONTEXT_WINDOW : 0),
    // 0 = unknown: no max_tokens is sent, so the gateway keeps its own default.
    maxTokens: capabilities.maxOutput ?? (config.provider === "ollama" ? DEFAULT_MAX_TOKENS : 0),
    compat: {
      supportsReasoningEffort: support.reasoning && !rejected.has("reasoning_effort"),
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsUsageInStreaming: !rejected.has("stream_options"),
      // Some gateways need the tools field on follow-up turns that replay tool calls.
      requiresToolsWithToolHistory: true,
      maxTokensField: "max_tokens",
      // Some proxies never send finish_reason; derive stop/toolUse as 1.1 did instead of failing the turn.
      supportsFinishReason: false,
    },
  };
}

function normalizeBaseUrl(value: string, fallback: string): string {
  return (value.trim() || fallback).replace(/\/+$/, "");
}

export function buildOpenRouterRouting(privacy: PrivacySettings): OpenRouterRouting {
  const routing: OpenRouterRouting = { allow_fallbacks: privacy.allowFallbacks };
  if (privacy.denyDataCollection) routing.data_collection = "deny";
  if (privacy.requireZDR) routing.zdr = true;
  return routing;
}

export interface OpenRouterModelInfo {
  id: string;
  name: string;
  contextLength: number | null;
  supportsTools: boolean;
  supportsReasoning?: boolean;
}

/**
 * Human-friendly context window size, e.g. `1M`, `128k`, `512`. Returns an
 * empty string when the size is unknown so callers can omit the suffix.
 */
export function formatContextWindow(contextLength: number | null | undefined): string {
  if (!contextLength || contextLength <= 0) return "";
  if (contextLength >= 1_000_000) return `${trimDecimal(contextLength / 1_000_000)}M`;
  if (contextLength >= 1_000) return `${Math.round(contextLength / 1_000)}k`;
  return String(contextLength);
}

function trimDecimal(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

const DEFAULT_LIST_TIMEOUT_MS = 30_000;

export class ModelListError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "ModelListError";
  }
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
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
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
  const url = `${baseUrl}/models${queryPart}`;
  return fetchModelListCatalog(url, apiKey, options);
}

interface ModelListFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Fetch and normalize an OpenAI-style `/models` catalog. Uses the injected
 * `fetchImpl` (with AbortController-based timeout) when provided, otherwise
 * Obsidian's `requestUrl` wrapped in `withTimeout`.
 */
async function fetchModelListCatalog(
  url: string,
  apiKey: string,
  options?: ModelListFetchOptions,
): Promise<OpenRouterModelInfo[]> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
  let status: number;
  let payload: unknown;
  try {
    if (options?.fetchImpl) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await options.fetchImpl(url, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        });
        status = response.status;
        payload = await response.json();
      } finally {
        window.clearTimeout(timer);
      }
    } else {
      const response = await withTimeout(
        requestUrl({
          url,
          headers: { Authorization: `Bearer ${apiKey}` },
          throw: false,
        }),
        timeoutMs,
        () => new RequestTimeoutError(),
      );
      status = response.status;
      payload = response.json;
    }
  } catch (error) {
    if (error instanceof RequestTimeoutError || isAbortError(error)) {
      throw new ModelListError("Timed out while listing models.", 408);
    }
    throw new ModelListError(`Failed to list models: ${(error as Error).message}`);
  }
  if (status < 200 || status >= 300) {
    throw new ModelListError(`Failed to list models (status ${status}).`, status);
  }
  return (parseModelsPayload(payload) ?? []).map((model) => ({
    id: model.id,
    name: model.name,
    contextLength: model.contextLength,
    supportsTools: model.supportsTools,
    supportsReasoning: model.supportsReasoning,
  }));
}

/**
 * Fetch a generic OpenAI-compatible `/models` list. Unlike OpenRouter, most
 * gateways do not expose reliable tool/reasoning metadata, so callers should
 * present the returned ids as plain model choices instead of inferring feature
 * support from the catalog.
 */
export async function listOpenAICompatibleModels(
  apiKey: string,
  options: {
    baseUrl: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<OpenRouterModelInfo[]> {
  const url = openAICompatibleModelsUrl(options.baseUrl);
  return fetchModelListCatalog(url, apiKey, options);
}

function openAICompatibleModelsUrl(baseUrl: string): string {
  return `${normalizeOpenAICompatibleApiBaseUrl(baseUrl)}/models`;
}

/**
 * The API root requests are built on: trailing slashes and a pasted
 * `/chat/completions` endpoint are removed, and a bare server root (OpenWebUI)
 * gets `/api`. A pasted endpoint names its own root, even an empty one
 * (`https://host/chat/completions`): 1.1 sent it as is, so it keeps working.
 */
export function normalizeOpenAICompatibleApiBaseUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl, DEFAULT_OPENAI_COMPATIBLE_BASE_URL);
  const normalized = base.replace(/\/chat\/completions$/i, "");
  if (normalized !== base) return normalized;
  try {
    const url = new URL(normalized);
    if (url.pathname === "" || url.pathname === "/") {
      url.pathname = "/api";
      return url.toString().replace(/\/+$/, "");
    }
  } catch {
    // Keep the original normalization for relative or otherwise non-URL test doubles.
  }
  return normalized;
}

class RequestTimeoutError extends Error {}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

