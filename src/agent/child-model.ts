import type { ThinkingChoice } from "../constants";
import {
  normalizeOpenAICompatibleApiBaseUrl,
  PROVIDERS,
  resolveTurnModel,
  thinkingChoices,
  type ModelConfig,
  type ProviderId,
} from "../llm/models";
import { findCatalogModel, modelCatalogLoaded } from "../llm/pricing-cache";
import { gatewayModelListed } from "../llm/capability-store";
import { urlWithUserinfo } from "../utils/url";

/** The chat's active provider, model config, and effort (structurally ActiveChatModelContext). */
export interface ChildModelContext {
  provider: ProviderId;
  modelConfig: ModelConfig;
  thinkingLevel: ThinkingChoice;
}

/** Per-call model and effort the main agent asked for on `subagent` start (S6). */
export interface ChildModelRequest {
  model?: string;
  effort?: string;
}

/** A `continue` carries no per-call model or effort; the child keeps the chat's model. */
export function resolveContinuedChildModel(
  resolve: ((request: ChildModelRequest) => ResolvedChildModel) | undefined,
  request: ChildModelRequest,
): ResolvedChildModel | undefined {
  if (request.model?.trim() || request.effort?.trim()) {
    throw new Error('subagent: model and effort work only for {action: "start"}, not "continue". Nothing was run.');
  }
  return resolve?.({});
}

/** The resolved child model and effort: display data plus the config to build it. */
export interface ResolvedChildModel {
  modelId: string;
  effort: ThinkingChoice;
  config: ModelConfig;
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
      if (gatewayModelListed("openai-compatible", baseUrl, requestedModel) === false) {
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
