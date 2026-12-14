import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { THINKING_LEVEL_ORDER } from "../constants";
import { isRecord } from "../utils/records";

/**
 * What one model can do, normalized from whatever source answered. Only the
 * parsers know vendor shapes; everything else reads this record.
 *
 * "Unknown" and "no" are different values: `reasoning: "unknown"` or an absent
 * `levels` means no source said, never "the model cannot".
 */
export interface ModelCapabilities {
  reasoning: "yes" | "no" | "unknown";
  /** Effort levels the model accepts, lowest first, `off` excluded. Absent = unknown. */
  levels?: ThinkingLevel[];
  /** The model can turn reasoning off (`none` / `off` / `false` listed). */
  canDisable?: boolean;
  /** The source says reasoning cannot be turned off (OpenRouter `reasoning.mandatory`). */
  mandatory?: boolean;
  /** The level the provider uses when the request names none. */
  defaultLevel?: ThinkingLevel;
  /**
   * The word the source lists for a level or for `off` ("High", "false"),
   * when it is not our level name. The request sends this word.
   */
  values?: Partial<Record<ThinkingLevel, string>>;
  contextWindow?: number;
  maxOutput?: number;
  /** Input types beyond text the model accepts. */
  image?: boolean;
  /** USD per million tokens. */
  price?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Which source answered each field (`/doctor` shows it). */
  sources: Partial<Record<CapabilityField, CapabilitySource>>;
}

export type CapabilityField = "reasoning" | "levels" | "contextWindow" | "maxOutput" | "image" | "price";

export type CapabilitySource =
  | "settings"
  | "LiteLLM /model_group/info"
  | "gateway /models"
  | "Ollama /api/show"
  | "LM Studio /api/v1/models"
  | "llama.cpp /props"
  | "OpenRouter catalog"
  | "OpenRouter catalog (guessed by name)";

/** A source's answer before merging: only the fields it knows. */
export type CapabilityAnswer = Omit<Partial<ModelCapabilities>, "sources">;

export const UNKNOWN_CAPABILITIES: ModelCapabilities = { reasoning: "unknown", sources: {} };

/** Levels offered when no source lists any: the set every effort-aware backend accepts. */
export const FALLBACK_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high"];

/** Words that turn reasoning off, across backends. */
const DISABLE_WORDS = new Set(["none", "off", "false", "disabled"]);

/**
 * Merge answers in priority order: the first source that answers a field
 * wins it. Reasoning "unknown" never overrides a later "yes" or "no".
 */
export function mergeCapabilities(answers: Array<{ source: CapabilitySource; answer: CapabilityAnswer | undefined }>): ModelCapabilities {
  const merged: ModelCapabilities = { reasoning: "unknown", sources: {} };
  for (const { source, answer } of answers) {
    if (!answer) continue;
    if (merged.reasoning === "unknown" && answer.reasoning && answer.reasoning !== "unknown") {
      merged.reasoning = answer.reasoning;
      merged.sources.reasoning = source;
    }
    if (merged.levels === undefined && answer.levels !== undefined) {
      merged.levels = answer.levels;
      merged.canDisable = answer.canDisable;
      merged.defaultLevel = answer.defaultLevel;
      if (answer.values) merged.values = answer.values;
      merged.sources.levels = source;
    }
    if (answer.mandatory) merged.mandatory = true;
    // A source that lists only on/off: no levels, but it knows whether the model can turn off.
    if (merged.levels === undefined && merged.canDisable === undefined && answer.levels === undefined && answer.canDisable !== undefined) {
      merged.canDisable = answer.canDisable;
      if (answer.values) merged.values = answer.values;
      merged.sources.levels = source;
    }
    takeNumber(merged, answer, "contextWindow", source);
    takeNumber(merged, answer, "maxOutput", source);
    if (merged.image === undefined && answer.image !== undefined) {
      merged.image = answer.image;
      merged.sources.image = source;
    }
    if (merged.price === undefined && answer.price !== undefined) {
      merged.price = answer.price;
      merged.sources.price = source;
    }
  }
  // A listed level means the model reasons, whatever flag came first.
  if (merged.levels?.length && merged.reasoning !== "yes") {
    merged.reasoning = "yes";
    merged.sources.reasoning = merged.sources.levels;
  }
  return merged;
}

function takeNumber(
  merged: ModelCapabilities,
  answer: CapabilityAnswer,
  field: "contextWindow" | "maxOutput",
  source: CapabilitySource,
): void {
  const value = answer[field];
  if (merged[field] !== undefined || typeof value !== "number" || !(value > 0)) return;
  merged[field] = value;
  merged.sources[field] = source;
}

/**
 * Read an effort list in any backend's words into our ladder. Unknown words
 * are dropped; `none`/`off`/`false` become `canDisable`; `on`/`true` alone say
 * "reasons, no levels".
 */
export function readEffortList(values: readonly unknown[], defaultValue?: unknown): CapabilityAnswer {
  const levels = new Set<ThinkingLevel>();
  const listed: Partial<Record<ThinkingLevel, string>> = {};
  let canDisable = false;
  let toggleOnly = false;
  for (const value of values) {
    const word = String(value).toLowerCase();
    if (DISABLE_WORDS.has(word)) {
      canDisable = true;
      if (listed.off === undefined && String(value) !== "none") listed.off = String(value);
    } else if (word === "on" || word === "true") toggleOnly = true;
    else if (isEffortLevel(word)) {
      levels.add(word);
      if (listed[word] === undefined && String(value) !== word) listed[word] = String(value);
    }
  }
  const ordered = THINKING_LEVEL_ORDER.filter((level) => levels.has(level));
  const defaultWord = typeof defaultValue === "string" ? defaultValue.toLowerCase() : undefined;
  return {
    reasoning: ordered.length > 0 || toggleOnly ? "yes" : canDisable ? "no" : "unknown",
    ...(ordered.length > 0 ? { levels: ordered } : {}),
    // An on/off list has no levels, but it still says whether reasoning can be turned off.
    ...(ordered.length > 0 || toggleOnly ? { canDisable } : {}),
    ...(Object.keys(listed).length > 0 ? { values: listed } : {}),
    ...(defaultWord && isEffortLevel(defaultWord) && ordered.includes(defaultWord) ? { defaultLevel: defaultWord } : {}),
  };
}

function isEffortLevel(word: string): word is ThinkingLevel {
  return word !== "off" && (THINKING_LEVEL_ORDER as readonly string[]).includes(word);
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function perMillion(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number.parseFloat(value) : typeof value === "number" ? value : Number.NaN;
  const scaled = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 1_000_000 * 100) / 100 : Number.NaN;
  // Scaling can overflow to Infinity: that is no price answer, like NaN.
  return Number.isFinite(scaled) ? scaled : undefined;
}

function priceFrom(input: unknown, output: unknown, cacheRead?: unknown, cacheWrite?: unknown): CapabilityAnswer["price"] {
  const inputPrice = perMillion(input);
  const outputPrice = perMillion(output);
  if (inputPrice === undefined || outputPrice === undefined) return undefined;
  return { input: inputPrice, output: outputPrice, cacheRead: perMillion(cacheRead) ?? 0, cacheWrite: perMillion(cacheWrite) ?? 0 };
}

function rows(payload: unknown): Record<string, unknown>[] {
  const data = isRecord(payload) ? payload.data : undefined;
  return Array.isArray(data) ? data.filter(isRecord) : [];
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
}

/**
 * LiteLLM `GET /model_group/info`. A group the cost map does not know reports
 * `supports_reasoning: false` with every other field null: that is "no data",
 * not "does not reason".
 */
export function parseLiteLLMModelGroup(payload: unknown, modelId: string): CapabilityAnswer | undefined {
  const group = rows(payload).find((row) => row.model_group === modelId);
  if (!group) return undefined;
  const efforts = strings(group.supported_reasoning_efforts);
  const known = efforts !== undefined || [group.max_input_tokens, group.max_output_tokens, group.input_cost_per_token].some((value) => value !== null && value !== undefined);
  if (!known && group.supports_reasoning !== true) return {};
  const answer: CapabilityAnswer = efforts?.length ? readEffortList(efforts) : {};
  answer.reasoning = group.supports_reasoning === true ? "yes" : group.supports_reasoning === false ? "no" : answer.reasoning;
  answer.contextWindow = num(group.max_input_tokens);
  answer.maxOutput = num(group.max_output_tokens);
  if (typeof group.supports_vision === "boolean") answer.image = group.supports_vision;
  // Cache prices are per deployment; a group of one has exactly one answer.
  const deployments = Array.isArray(group.deployment_pricing) ? group.deployment_pricing.filter(isRecord) : [];
  const costs = deployments.length === 1 && isRecord(deployments[0]?.costs) ? deployments[0].costs : {};
  answer.price = priceFrom(group.input_cost_per_token, group.output_cost_per_token, costs.cache_read_input_token_cost, costs.cache_creation_input_token_cost);
  return answer;
}

/**
 * A `/models` list in the OpenRouter shape (`reasoning.supported_efforts`), the
 * models.dev / Vercel shape (`reasoning_options`), or LiteLLM's plain list
 * (`max_input_tokens`). Parsed by field, not by vendor.
 */
export function parseModelList(payload: unknown, modelId: string): CapabilityAnswer | undefined {
  const row = rows(payload).find((entry) => entry.id === modelId);
  if (!row) return undefined;
  const answer: CapabilityAnswer = {};
  const reasoning = isRecord(row.reasoning) ? row.reasoning : undefined;
  if (reasoning?.mandatory === true) answer.mandatory = true;
  const efforts = strings(reasoning?.supported_efforts);
  if (efforts) Object.assign(answer, readEffortList(efforts, reasoning?.default_effort));
  const options = Array.isArray(row.reasoning_options) ? row.reasoning_options.filter(isRecord) : undefined;
  const effortOption = options?.find((option) => option.type === "effort");
  const optionValues = strings(effortOption?.values);
  if (!efforts && optionValues) Object.assign(answer, readEffortList(optionValues));
  if (answer.reasoning === undefined || answer.reasoning === "unknown") {
    if (options?.length) answer.reasoning = "yes";
    else if (strings(row.tags)?.includes("reasoning")) answer.reasoning = "yes";
  }
  const topProvider = isRecord(row.top_provider) ? row.top_provider : undefined;
  answer.contextWindow = num(row.context_length) ?? num(row.context_window) ?? num(row.max_input_tokens);
  answer.maxOutput = num(topProvider?.max_completion_tokens) ?? num(row.max_output_tokens) ?? num(row.max_tokens);
  const architecture = isRecord(row.architecture) ? row.architecture : undefined;
  const modalities = strings(architecture?.input_modalities) ?? strings(isRecord(row.modalities) ? row.modalities.input : undefined);
  if (modalities) answer.image = modalities.includes("image");
  const pricing = isRecord(row.pricing) ? row.pricing : undefined;
  if (pricing) {
    answer.price = priceFrom(pricing.prompt ?? pricing.input, pricing.completion ?? pricing.output, pricing.input_cache_read, pricing.input_cache_write);
  }
  return answer;
}

/** Ollama `POST /api/show`: `capabilities`, `thinking.values`, `model_info["<arch>.context_length"]`. */
export function parseOllamaShow(payload: unknown): CapabilityAnswer | undefined {
  if (!isRecord(payload)) return undefined;
  const capabilities = strings(payload.capabilities) ?? [];
  const thinking = isRecord(payload.thinking) ? payload.thinking : undefined;
  const values = Array.isArray(thinking?.values) ? thinking.values : undefined;
  const answer: CapabilityAnswer = values
    ? readEffortList(values, thinking?.default)
    : { reasoning: capabilities.length ? (capabilities.includes("thinking") ? "yes" : "no") : "unknown" };
  if (values && answer.reasoning === "unknown" && capabilities.includes("thinking")) answer.reasoning = "yes";
  const modelInfo = isRecord(payload.model_info) ? payload.model_info : {};
  const contextKey = Object.keys(modelInfo).find((key) => key.endsWith(".context_length"));
  answer.contextWindow = contextKey ? num(modelInfo[contextKey]) : undefined;
  if (capabilities.length) answer.image = capabilities.includes("vision");
  return answer;
}

/** LM Studio `GET /api/v1/models` (0.4+): `capabilities.reasoning.allowed_options`. Absent `reasoning` means no config is exposed, so unknown — never "no" (#576 L7). */
export function parseLMStudioModels(payload: unknown, modelId: string): CapabilityAnswer | undefined {
  const list = isRecord(payload) && Array.isArray(payload.models) ? payload.models.filter(isRecord) : rows(payload);
  const row = list.find((entry) => entry.key === modelId || entry.id === modelId);
  if (!row) return undefined;
  const capabilities = isRecord(row.capabilities) ? row.capabilities : {};
  const reasoning = isRecord(capabilities.reasoning) ? capabilities.reasoning : undefined;
  const allowed = Array.isArray(reasoning?.allowed_options) ? reasoning.allowed_options : undefined;
  const answer: CapabilityAnswer = allowed ? readEffortList(allowed, reasoning?.default) : { reasoning: reasoning ? "yes" : "unknown" };
  answer.contextWindow = num(row.max_context_length);
  if (typeof capabilities.vision === "boolean") answer.image = capabilities.vision;
  return answer;
}

/** llama.cpp `GET /props`: levels come from the chat template. */
export function parseLlamaCppProps(payload: unknown): CapabilityAnswer | undefined {
  if (!isRecord(payload)) return undefined;
  const caps = isRecord(payload.chat_template_caps) ? payload.chat_template_caps : undefined;
  const settings = isRecord(payload.default_generation_settings) ? payload.default_generation_settings : undefined;
  if (!caps && !settings) return undefined;
  const levels = Array.isArray(caps?.reasoning_effort_levels) ? caps.reasoning_effort_levels : undefined;
  // A rejected level is answered with HTTP 400 by the server, so never offer it (#576 L8).
  const rejected = new Set((Array.isArray(caps?.reasoning_effort_rejected) ? caps.reasoning_effort_rejected : []).map((level) => String(level).toLowerCase()));
  const accepted = levels?.filter((level) => !rejected.has(String(level).toLowerCase()));
  const answer: CapabilityAnswer = accepted ? readEffortList(accepted) : {};
  // llama.cpp turns reasoning off for "none" whatever the template lists.
  if (answer.levels?.length) answer.canDisable = true;
  // Every listed level rejected: the model still reasons and still turns off with "none", but no level can be offered.
  if (levels?.length && accepted?.length === 0) {
    answer.reasoning = "yes";
    answer.canDisable = true;
  }
  answer.contextWindow = num(settings?.n_ctx);
  const modalities = isRecord(payload.modalities) ? payload.modalities : undefined;
  if (typeof modalities?.vision === "boolean") answer.image = modalities.vision;
  return answer;
}
