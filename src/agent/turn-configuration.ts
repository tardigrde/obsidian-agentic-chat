import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ThinkingChoice } from "../constants";
import type { AgenticChatSettings } from "../settings-schema";
import { capabilitiesGeneration } from "../llm/capability-store";
import { pricingCatalogVersion } from "../llm/pricing-cache";
import { agentThinkingLevel, buildModel, modelCapabilities, thinkingChoiceLabel, thinkingChoices, type AgentModel, type ModelConfig } from "../llm/models";
import type { ModelCapabilities } from "../llm/capabilities";
import type { StoredModelSelection } from "../session/stored-model";
import { chatModelConfig, resolveChatModel, type LostProfile, type ResolvedChatModel } from "./chat-model";
import { resolveThinkingLevelForTurn } from "./turn-control";

export interface AgentTurnConfigurationOptions {
  getSettings: () => AgenticChatSettings;
  /** What the active session stores for this chat; absent means follow the settings default. */
  getStoredModel?: () => StoredModelSelection;
  resolveSupportedThinkingLevels?: (config: ModelConfig) => ThinkingChoice[];
}

/**
 * Owns the small cache behind the effort picker and resolves the active turn
 * configuration. AgentService decides when to push these resolved values into
 * the live pi Agent; this class only resolves the next-turn configuration.
 */
export class AgentTurnConfiguration {
  private readonly getSettings: () => AgenticChatSettings;
  private readonly getStoredModel: (() => StoredModelSelection) | undefined;
  private readonly resolveSupportedThinkingLevels: (config: ModelConfig) => ThinkingChoice[];
  private cachedLevels: { key: string; generation: number; catalog: object | null; levels: ThinkingChoice[] } | null = null;

  constructor(options: AgentTurnConfigurationOptions) {
    this.getSettings = options.getSettings;
    this.getStoredModel = options.getStoredModel;
    this.resolveSupportedThinkingLevels =
      options.resolveSupportedThinkingLevels ?? thinkingChoices;
  }

  /** The provider/model/effort this chat will use next, including any fallback. */
  getActiveModelSelection(): ResolvedChatModel {
    const settings = this.getSettings();
    return resolveChatModel(settings, this.getStoredModel?.());
  }

  getActiveProvider(): ResolvedChatModel["provider"] {
    return this.getActiveModelSelection().provider;
  }

  getActiveProfileId(): string {
    return this.getActiveModelSelection().profileId;
  }

  getLostProfile(): LostProfile | undefined {
    return this.getActiveModelSelection().lost;
  }

  getActiveModelId(): string {
    return this.getActiveModelSelection().modelId;
  }

  /** The choice the chat stores, clamped to what the active model offers. */
  getActiveThinkingSelection(): ThinkingChoice {
    return this.getActiveModelSelection().thinkingLevel;
  }

  /** The choice the next message uses, clamped to what the active model offers. */
  getActiveThinkingLevel(): ThinkingChoice {
    return this.thinkingChoiceForTurn(this.getSettings());
  }

  /** The active choice as the knob shows it: `default (high)` when the provider says. */
  getActiveThinkingLabel(): string {
    const settings = this.getSettings();
    return thinkingChoiceLabel(this.modelConfigForTurn(settings), this.thinkingChoiceForTurn(settings));
  }

  /** What is known about the active model, and which source said it (`/doctor`). */
  getActiveModelCapabilities(): ModelCapabilities {
    return modelCapabilities(this.modelConfigForTurn(this.getSettings()));
  }

  /**
   * The choices the active model offers; recomputed when the provider, its
   * base URL, the model, or a probe result changes.
   */
  getActiveThinkingLevels(): ThinkingChoice[] {
    const config = this.modelConfigForTurn(this.getSettings());
    const key = JSON.stringify([config.profileId, config.provider, config.modelId, config.ollamaBaseUrl, config.openaiCompatibleBaseUrl, config.openaiCompatibleApiFormat]);
    // Both sources change what the model offers: the gateway probe and the model catalog.
    const generation = capabilitiesGeneration();
    const catalog = pricingCatalogVersion();
    if (this.cachedLevels?.key === key && this.cachedLevels.generation === generation && this.cachedLevels.catalog === catalog) {
      return this.cachedLevels.levels;
    }
    const levels = this.resolveSupportedThinkingLevels(config);
    this.cachedLevels = { key, generation, catalog, levels };
    return levels;
  }

  modelConfigForTurn(settings: AgenticChatSettings = this.getSettings()): ModelConfig {
    const selection = resolveChatModel(settings, this.getStoredModel?.());
    return chatModelConfig(settings, selection.profileId, selection.modelId);
  }

  buildModelForTurn(settings: AgenticChatSettings = this.getSettings()): AgentModel {
    return buildModel(this.modelConfigForTurn(settings), this.thinkingChoiceForTurn(settings));
  }

  thinkingChoiceForTurn(settings: AgenticChatSettings = this.getSettings()): ThinkingChoice {
    const selection = resolveChatModel(settings, this.getStoredModel?.());
    return resolveThinkingLevelForTurn(selection.thinkingLevel, this.getActiveThinkingLevels());
  }

  /** The level the agent loop runs at; the model built for the same choice tells `default` from `off`. */
  thinkingLevelForTurn(settings: AgenticChatSettings = this.getSettings()): ThinkingLevel {
    return agentThinkingLevel(this.thinkingChoiceForTurn(settings));
  }
}
