import { THINKING_CHOICE_ORDER, THINKING_LEVEL_ORDER, type ThinkingChoice } from "../constants";
import { type Model, type OpenRouterRouting, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { FALLBACK_LEVELS, mergeCapabilities, type CapabilityAnswer, type CapabilitySource, type ModelCapabilities } from "./capabilities";
import { gatewayCapabilities, rejectedFields, RESPONSES_REASONING_TOKEN } from "./capability-store";
import {
  DEFAULT_OLLAMA_BASE_URL,
  OPENAI_COMPATIBLE_API_FORMATS,
  normalizeOllamaBaseUrl,
  normalizeOpenAICompatibleApiBaseUrl,
  openAICompatibleModelsUrl,
  type OpenAICompatibleApiFormat,
} from "./model-urls";
export {
  apiFormatFromBaseUrl,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  normalizeOpenAICompatibleApiBaseUrl,
  OPENAI_COMPATIBLE_API_FORMATS,
  type OpenAICompatibleApiFormat,
} from "./model-urls";
import { findCatalogModel, type CompactModelInfo } from "./pricing-cache";
import { urlWithUserinfo } from "../utils/url";
import {
  fetchModelListCatalog,
  listOpenRouterModels,
  ModelListError,
  OPENROUTER_BASE_URL,
  type ModelListFetchOptions,
  type OpenRouterModelInfo,
} from "./model-catalog";
export { initPricingCache } from "./pricing-cache";
export { listOpenRouterModels, ModelListError, OPENROUTER_BASE_URL, type OpenRouterModelInfo };

/** Canonical reasoning-effort ladder, lowest → highest, in UI order. */
export { THINKING_LEVEL_ORDER };

/**
 * The choices the picker offers for a model, in order: `default`, then `off`
 * when the model can turn reasoning off, then its effort levels. A model that
 * does not reason offers only `off`.
 */
/**
 * Whether a Responses gateway rejected the `reasoning` field for this model.
 * One lookup shared by the menu and the built model, so they can never
 * disagree about whether thinking is off.
 */
function responsesReasoningRejected(config: ModelConfig, baseUrl?: string): boolean {
  if (config.provider !== "openai-compatible" || config.openaiCompatibleApiFormat !== "responses") return false;
  const root =
    baseUrl ??
    urlWithUserinfo(
      normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl, "responses"),
      config.openaiCompatibleBaseUrlCredentials,
    );
  return rejectedFields(config.provider, root, config.modelId, "openai-responses", config.profileId).has(RESPONSES_REASONING_TOKEN);
}

function completionsReasoningEffortRejected(config: ModelConfig): boolean {
  if (config.provider !== "openai-compatible" || config.openaiCompatibleApiFormat === "responses") return false;
  const root = urlWithUserinfo(
    normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl, "chat-completions"),
    config.openaiCompatibleBaseUrlCredentials,
  );
  return rejectedFields(config.provider, root, config.modelId, "openai-completions", config.profileId).has("reasoning_effort");
}

export function thinkingChoices(config: ModelConfig): ThinkingChoice[] {
  // A Responses gateway that rejected `reasoning` is built with reasoning off
  // (see buildModel), so the menu mirrors the model and offers only `off` (#587).
  if (responsesReasoningRejected(config)) return ["off"];
  const support = thinkingSupport(config.provider, modelCapabilities(config));
  if (!support.reasoning) return ["off"];
  // A gateway that refused reasoning_effort gets no unsent effort levels
  // offered in the knob (A10-M10): only Default remains.
  if (completionsReasoningEffortRejected(config)) return ["default"];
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
): { model: AgentModel; choice: ThinkingChoice; level: ThinkingLevel } {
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
  const canDisable = !capabilities.mandatory && (provider === "openrouter" || capabilities.canDisable === true);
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

/** Heal an unknown persisted API format to Chat Completions (the pre-#587 default). */
export function healApiFormat(value: unknown): OpenAICompatibleApiFormat {
  return typeof value === "string" && (OPENAI_COMPATIBLE_API_FORMATS as readonly string[]).includes(value)
    ? (value as OpenAICompatibleApiFormat)
    : "chat-completions";
}

/** The chat model this plugin streams through: Chat Completions or Responses (#587). */
export type AgentModel = (Model<"openai-completions"> | Model<"openai-responses">) & ProfiledModel;

/**
 * The profile a built model belongs to. It travels with the model, so the one
 * place that sends requests (stream-runtime) picks that profile's key (#673).
 */
export interface ProfiledModel {
  profileId?: string;
}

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
  /** The profile this setup came from (#673); absent means the provider's starting profile. */
  profileId?: string;
  /** OpenRouter model id, Ollama tag, or OpenAI-compatible model id. */
  modelId: string;
  privacy: PrivacySettings;
  /** Base URL of the local Ollama server (OpenAI-compatible endpoint is `${baseUrl}/v1`). */
  ollamaBaseUrl: string;
  /** Runtime-only credentials moved out of the Ollama URL. */
  ollamaBaseUrlCredentials?: string;
  /** Base URL whose `/chat/completions` endpoint follows the OpenAI chat completions API. */
  openaiCompatibleBaseUrl: string;
  /** Runtime-only credentials moved out of the gateway URL. */
  openaiCompatibleBaseUrlCredentials?: string;
  /** Wire format of the OpenAI-compatible gateway: Chat Completions or Responses (#587). */
  openaiCompatibleApiFormat: OpenAICompatibleApiFormat;
  /** Context-window override for OpenAI-compatible (0 = auto-detect / unknown). */
  openaiCompatibleContextWindow?: number;
}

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
    const gateway = gatewayCapabilities(
      "openai-compatible",
      urlWithUserinfo(
        normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl, config.openaiCompatibleApiFormat),
        config.openaiCompatibleBaseUrlCredentials,
      ),
      config.modelId,
      config.profileId,
    );
    if (gateway) answers.push(...answersFrom(gateway));
  }
  if (config.provider === "ollama") {
    const gateway = gatewayCapabilities(
      "ollama",
      urlWithUserinfo(normalizeOllamaBaseUrl(config.ollamaBaseUrl, DEFAULT_OLLAMA_BASE_URL), config.ollamaBaseUrlCredentials),
      config.modelId,
      config.profileId,
    );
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
  // A cache from before mandatory-reasoning existed cannot prove Off works;
  // be conservative until the refresh lands (A10-M9).
  const legacyWithoutOff = info.legacy === true && typeof map?.off !== "string";
  return {
    reasoning: info.re === 1 ? "yes" : "no",
    ...(levels?.length ? { levels, canDisable: typeof map?.off === "string", values: catalogValues(map) } : {}),
    ...(info.mo || legacyWithoutOff ? { mandatory: true } : {}),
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
export function buildModel(config: ModelConfig, choice: ThinkingChoice = "default"): AgentModel {
  const model: AgentModel = buildProviderModel(config, choice);
  if (config.profileId && config.profileId !== config.provider) model.profileId = config.profileId;
  return model;
}

/** The base URL a setup sends its requests to, with its URL credentials. */
export function modelBaseUrl(config: ModelConfig): string {
  if (config.provider === "openrouter") return OPENROUTER_BASE_URL;
  if (config.provider === "ollama") {
    return `${urlWithUserinfo(normalizeOllamaBaseUrl(config.ollamaBaseUrl, DEFAULT_OLLAMA_BASE_URL), config.ollamaBaseUrlCredentials)}/v1`;
  }
  return urlWithUserinfo(
    normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl, config.openaiCompatibleApiFormat),
    config.openaiCompatibleBaseUrlCredentials,
  );
}

function buildProviderModel(config: ModelConfig, choice: ThinkingChoice): AgentModel {
  const capabilities = modelCapabilities(config);
  const support = thinkingSupport(config.provider, capabilities);
  const shared = {
    id: config.modelId,
    name: config.modelId,
    reasoning: support.reasoning,
    ...(support.reasoning ? { thinkingLevelMap: thinkingLevelMap(support, choice) } : {}),
    // A known text-only model says so; otherwise allow images and let the
    // provider answer when it cannot read them (U4 #6).
    input: capabilities.image === false ? (["text"] as Array<"text" | "image">) : (["text", "image"] as Array<"text" | "image">),
    cost: capabilities.price ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (config.provider === "openrouter") {
    const model: Model<"openai-completions"> = {
      ...shared,
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: OPENROUTER_BASE_URL,
      // Unknown context window is 0 (compaction off), never a guessed 128k (A10-M3).
      contextWindow: capabilities.contextWindow ?? 0,
      maxTokens: capabilities.maxOutput ?? DEFAULT_MAX_TOKENS,
    };
    model.compat = { openRouterRouting: buildOpenRouterRouting(config.privacy) };
    return model;
  }
  const baseUrl = modelBaseUrl(config);
  // A gateway's unknown context (0) turns compaction off; an unknown output
  // cap (0) sends no limit, so the gateway keeps its own default. Ollama
  // keeps its old guesses on both.
  const contextWindow = capabilities.contextWindow ?? (config.provider === "ollama" ? DEFAULT_CONTEXT_WINDOW : 0);
  const maxTokens = capabilities.maxOutput ?? (config.provider === "ollama" ? DEFAULT_MAX_TOKENS : 0);
  if (config.provider === "openai-compatible" && config.openaiCompatibleApiFormat === "responses") {
    // A gateway that rejected `reasoning` (the Meta 400 names `reasoning_effort`,
    // see stream-runtime) is built without reasoning, as Chat Completions turns
    // reasoning_effort off through its compat flag (#587).
    const model: Model<"openai-responses"> = {
      ...shared,
      api: "openai-responses",
      reasoning: support.reasoning && !responsesReasoningRejected(config, baseUrl),
      provider: config.provider,
      baseUrl,
      cost: shared.cost,
      contextWindow,
      maxTokens,
      // The completions compat fields do not apply to a Responses model. The
      // system role is safer for unknown gateways; every other Responses
      // compat field stays at the library default.
      compat: {
        supportsDeveloperRole: false,
      },
    };
    return model;
  }
  const rejected = rejectedFields(config.provider, baseUrl, config.modelId, "openai-completions", config.profileId);
  return {
    ...shared,
    api: "openai-completions",
    provider: config.provider,
    baseUrl,
    // Local inference is free; pi-ai computes cost from these per-million rates.
    cost: config.provider === "ollama" ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : shared.cost,
    contextWindow,
    maxTokens,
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

export function buildOpenRouterRouting(privacy: PrivacySettings): OpenRouterRouting {
  const routing: OpenRouterRouting = { allow_fallbacks: privacy.allowFallbacks };
  if (privacy.denyDataCollection) routing.data_collection = "deny";
  if (privacy.requireZDR) routing.zdr = true;
  return routing;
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
    apiFormat: OpenAICompatibleApiFormat;
  } & ModelListFetchOptions,
): Promise<OpenRouterModelInfo[]> {
  const url = openAICompatibleModelsUrl(options.baseUrl, options.apiFormat);
  return fetchModelListCatalog(url, apiKey, options);
}
