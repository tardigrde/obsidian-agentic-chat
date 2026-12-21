import type { ThinkingChoice } from "../constants";
import {
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  PROVIDERS,
  type ModelConfig,
  type ProviderId,
} from "../llm/models";
import { activeModelId, apiKeyForProvider, type AgenticChatSettings } from "../settings-schema";
import type { StoredModelSelection } from "../session/stored-model";

/** The provider, model, and effort one chat uses for its next turn. */
export interface ResolvedChatModel {
  provider: ProviderId;
  modelId: string;
  thinkingLevel: ThinkingChoice;
  /** Set when the stored model was unusable and the settings default replaced it. */
  fallback?: { provider: string; modelId: string };
}

/** A resolved chat model plus the provider wiring a caller needs to build it. */
export interface ActiveChatModelContext {
  provider: ProviderId;
  modelConfig: ModelConfig;
  thinkingLevel: ThinkingChoice;
}

/**
 * Resolve a chat's model from what its session stored: the chat keeps its own
 * provider/model/effort when stored; a session with no stored model follows the
 * settings default. A stored provider that is unknown or has no API key falls
 * back to the default with a notice; the stored entry is left untouched.
 */
export function resolveChatModel(
  settings: AgenticChatSettings,
  stored: StoredModelSelection | null | undefined,
): ResolvedChatModel {
  const thinkingLevel = stored?.thinkingLevel ?? settings.thinkingLevel;
  const model = stored?.model;
  if (!model) {
    return { provider: settings.provider, modelId: activeModelId(settings), thinkingLevel };
  }
  if (!isProviderReady(settings, model.provider) || !model.modelId.trim()) {
    const modelId = activeModelId(settings);
    // The stored model is the default itself: nothing is replaced, so no notice.
    if (model.provider === settings.provider && model.modelId === modelId) return { provider: settings.provider, modelId, thinkingLevel };
    return { provider: settings.provider, modelId, thinkingLevel, fallback: { provider: model.provider, modelId: model.modelId } };
  }
  return { provider: model.provider, modelId: model.modelId, thinkingLevel };
}

/** True when `provider` is a known provider this install can send to. */
export function isProviderReady(settings: AgenticChatSettings, provider: string): provider is ProviderId {
  if (!(PROVIDERS as readonly string[]).includes(provider)) return false;
  return Boolean(apiKeyForProvider(settings, provider));
}

/** The one-time notice for a chat that fell back to the settings default model. */
export function modelFallbackNotice(selection: ResolvedChatModel): string | undefined {
  if (!selection.fallback) return undefined;
  return (
    `Agentic Chat: this chat's saved model (${selection.fallback.provider} · ${selection.fallback.modelId}) is not set up ` +
    `or has no API key. Using the default ${selection.provider} · ${selection.modelId} for this chat.`
  );
}

/** Build a model config for a chat's provider/model with the shared provider settings. */
export function chatModelConfig(settings: AgenticChatSettings, provider: ProviderId, modelId: string): ModelConfig {
  return {
    provider,
    modelId,
    privacy: settings.privacy,
    ollamaBaseUrl: settings.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL,
    ollamaBaseUrlCredentials: settings.ollamaBaseUrlCredentials,
    openaiCompatibleBaseUrl: settings.openaiCompatibleBaseUrl || DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
    openaiCompatibleBaseUrlCredentials: settings.openaiCompatibleBaseUrlCredentials,
    openaiCompatibleApiFormat: settings.openaiCompatibleApiFormat,
    openaiCompatibleContextWindow: settings.openaiCompatibleContextWindow,
  };
}
