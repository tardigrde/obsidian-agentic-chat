import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ThinkingChoice } from "../constants";
import type { AgenticChatSettings } from "../settings-schema";
import { activeModelConfig, activeModelId } from "../settings-schema";
import { capabilitiesGeneration } from "../llm/capability-store";
import { agentThinkingLevel, buildModel, modelCapabilities, thinkingChoiceLabel, thinkingChoices, type AgentModel, type ModelConfig } from "../llm/models";
import type { ModelCapabilities } from "../llm/capabilities";
import {
  normalizeModelOverride,
  resolveModelConfigForTurn,
  resolveThinkingLevelForTurn,
  visibleModelOverride,
} from "./turn-control";

export interface AgentTurnConfigurationOptions {
  getSettings: () => AgenticChatSettings;
  resolveSupportedThinkingLevels?: (config: ModelConfig) => ThinkingChoice[];
}

/**
 * Owns per-turn model overrides and the small cache behind the effort picker.
 * AgentService decides when to push these resolved values into the live pi
 * Agent; this class only tracks and resolves the next-turn configuration.
 */
export class AgentTurnConfiguration {
  private readonly getSettings: () => AgenticChatSettings;
  private readonly resolveSupportedThinkingLevels: (config: ModelConfig) => ThinkingChoice[];
  private modelOverride: string | null = null;
  private overrideRevision = 0;
  private cachedLevels: { key: string; generation: number; levels: ThinkingChoice[] } | null = null;

  constructor(options: AgentTurnConfigurationOptions) {
    this.getSettings = options.getSettings;
    this.resolveSupportedThinkingLevels =
      options.resolveSupportedThinkingLevels ?? thinkingChoices;
  }

  setModelOverride(modelId: string | null): void {
    this.modelOverride = normalizeModelOverride(modelId);
    this.overrideRevision += 1;
  }

  getModelOverride(): string | null {
    return visibleModelOverride(this.getSettings().provider, this.modelOverride);
  }

  getActiveModelId(): string {
    return this.getModelOverride() ?? activeModelId(this.getSettings());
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
    const key = JSON.stringify([config.provider, config.modelId, config.ollamaBaseUrl, config.openaiCompatibleBaseUrl, config.openaiCompatibleApiFormat]);
    const generation = capabilitiesGeneration();
    if (this.cachedLevels?.key === key && this.cachedLevels.generation === generation) return this.cachedLevels.levels;
    const levels = this.resolveSupportedThinkingLevels(config);
    this.cachedLevels = { key, generation, levels };
    return levels;
  }

  modelConfigForTurn(settings: AgenticChatSettings = this.getSettings()): ModelConfig {
    return resolveModelConfigForTurn(activeModelConfig(settings), this.modelOverride);
  }

  buildModelForTurn(settings: AgenticChatSettings = this.getSettings()): AgentModel {
    return buildModel(this.modelConfigForTurn(settings), this.thinkingChoiceForTurn(settings));
  }

  thinkingChoiceForTurn(settings: AgenticChatSettings = this.getSettings()): ThinkingChoice {
    return resolveThinkingLevelForTurn(settings.thinkingLevel, this.getActiveThinkingLevels());
  }

  /** The level the agent loop runs at; the model built for the same choice tells `default` from `off`. */
  thinkingLevelForTurn(settings: AgenticChatSettings = this.getSettings()): ThinkingLevel {
    return agentThinkingLevel(this.thinkingChoiceForTurn(settings));
  }

  overrideToken(): number {
    return this.overrideRevision;
  }

  consumeOverrides(token?: number): void {
    if (token === undefined || token === this.overrideRevision) this.modelOverride = null;
  }
}
