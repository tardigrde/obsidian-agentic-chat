import type { ThinkingChoice } from "../constants";
import {
  normalizeOpenAICompatibleApiBaseUrl,
  PROVIDERS,
  resolveTurnModel,
  thinkingChoices,
  type ModelConfig,
  type ProviderId,
} from "../llm/models";
import { normalizeOllamaBaseUrl } from "../llm/model-urls";
import { findCatalogModel, modelCatalogLoaded } from "../llm/pricing-cache";
import { gatewayModelListed } from "../llm/capability-store";
import { apiKeyForProfile, listProfiles, profileByName, profileModelConfig } from "../profile-settings";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../settings-schema";
import { urlWithUserinfo } from "../utils/url";

/** Stable provider + server origin identity for a model destination. */
export function childDestinationKey(config: ModelConfig): string {
  if (config.provider === "openrouter") return "openrouter|https://openrouter.ai";
  const raw =
    config.provider === "ollama"
      ? normalizeOllamaBaseUrl(config.ollamaBaseUrl, DEFAULT_SETTINGS.ollamaBaseUrl)
      : normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl, config.openaiCompatibleApiFormat);
  try {
    return `${config.provider}|${new URL(raw.trim()).origin.toLowerCase()}`;
  } catch {
    return `${config.provider}|${raw.trim().toLowerCase()}`;
  }
}

/** The chat's active provider, model config, and effort (structurally ActiveChatModelContext). */
export interface ChildModelContext {
  provider: ProviderId;
  modelConfig: ModelConfig;
  thinkingLevel: ThinkingChoice;
}

/** Per-call profile, model and effort the main agent asked for on `subagent` start (S6, #673). */
export interface ChildModelRequest {
  profile?: string;
  model?: string;
  effort?: string;
}

/**
 * The context of a start on another saved profile. The name comes from the
 * model, so a wrong one names the profiles that exist. The chat's effort stays.
 */
export function profileChildContext(settings: AgenticChatSettings, active: ChildModelContext, name: string): ChildModelContext {
  const profile = profileByName(settings, name);
  const modelConfig = profile && profileModelConfig(settings, profile.id);
  if (!profile || !modelConfig) {
    const names = listProfiles(settings).map((candidate) => `"${candidate.name}"`).join(", ");
    throw new Error(`subagent: no single profile is called "${name}". Saved profiles: ${names}. Nothing was run.`);
  }
  if (!apiKeyForProfile(settings, profile.id)) {
    throw new Error(`subagent: the profile "${profile.name}" has no API key. The user adds it in Settings → Models. Nothing was run.`);
  }
  return { provider: profile.provider, modelConfig, thinkingLevel: active.thinkingLevel };
}

/** A `continue` carries no per-call profile, model or effort; the child keeps the chat's model. */
export function resolveContinuedChildModel(
  resolve: ((request: ChildModelRequest) => ResolvedChildModel) | undefined,
  request: ChildModelRequest,
  pinned?: ResolvedChildModel,
): ResolvedChildModel | undefined {
  if (request.model?.trim() || request.effort?.trim() || request.profile?.trim()) {
    throw new Error('subagent: profile, model and effort work only for {action: "start"}, not "continue". Nothing was run.');
  }
  return pinned ?? resolve?.({});
}

/** The resolved child model and effort: display data plus the config to build it. */
export interface ResolvedChildModel {
  modelId: string;
  effort: ThinkingChoice;
  config: ModelConfig;
  /** The saved profile the start named; a `continue` stays on it. */
  pinnedProfile?: string;
}

function otherProviderPrefix(modelId: string, provider: ProviderId): string | undefined {
  const lower = modelId.toLowerCase();
  return PROVIDERS.find(
    (other) => other !== provider && (lower === other || lower.startsWith(`${other}/`) || lower.startsWith(`${other}:`)),
  );
}

/**
 * Resolve and validate one `subagent` start's model and effort (S6, SUB-11).
 * Without them the child uses the chat's own provider, model, and effort. A
 * requested model must belong to the chat's provider; where a local model list
 * is known (the OpenRouter catalog, or a cached gateway `/models` list), an
 * unknown id is rejected. An effort the target model does not offer is rejected.
 */
export function resolveChildModel(active: ChildModelContext, request: ChildModelRequest = {}): ResolvedChildModel {
  const requestedModel = request.model?.trim() || undefined;
  const requestedEffort = request.effort?.trim().toLowerCase() || undefined;
  let config = active.modelConfig;
  if (!requestedModel && !config.modelId.trim()) throw new Error("subagent: this profile has no model set. Pass a model, or ask the user to set one in Settings → Models.");
  if (requestedModel) {
    if (active.provider !== "openai-compatible") {
      const other = otherProviderPrefix(requestedModel, active.provider);
      if (other) {
        throw new Error(
          `subagent: model "${requestedModel}" belongs to provider "${other}", not this chat's provider "${active.provider}". Use a model from ${active.provider}.`,
        );
      }
    }
    config = { ...active.modelConfig, modelId: requestedModel };
    if (active.provider === "openrouter" && modelCatalogLoaded() && !findCatalogModel("openrouter", requestedModel)) {
      throw new Error(
        `subagent: unknown OpenRouter model "${requestedModel}". Choose a model from this chat's OpenRouter catalog.`,
      );
    }
    if (active.provider === "openai-compatible") {
      const baseUrl = urlWithUserinfo(
        normalizeOpenAICompatibleApiBaseUrl(config.openaiCompatibleBaseUrl, config.openaiCompatibleApiFormat),
        config.openaiCompatibleBaseUrlCredentials,
      );
      if (gatewayModelListed("openai-compatible", baseUrl, requestedModel, config.profileId) === false) {
        throw new Error(`subagent: model "${requestedModel}" is not in this gateway's cached model list.`);
      }
    }
  }
  const choices = thinkingChoices(config);
  let choice = active.thinkingLevel;
  if (requestedEffort) {
    if (!(choices as readonly string[]).includes(requestedEffort)) {
      throw new Error(
        `subagent: effort "${requestedEffort}" is not offered by model "${config.modelId}". Available: ${choices.join(", ")}.`,
      );
    }
    choice = requestedEffort as ThinkingChoice;
  }
  const turn = resolveTurnModel(config, choice);
  return { modelId: config.modelId, effort: turn.choice, config };
}
