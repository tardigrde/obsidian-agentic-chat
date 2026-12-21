import type { ThinkingChoice } from "../constants";
import type { ModelCapabilities } from "../llm/capabilities";
import type { ProviderId } from "../llm/models";
import type { ObsidianSessionManager } from "../session/session-manager";
import type { AgenticChatSettings } from "../settings-schema";
import { noticeOnce } from "../ui/notifications";
import {
  modelFallbackNotice,
  type ActiveChatModelContext,
  type ResolvedChatModel,
} from "./chat-model";
import type { AgentTurnConfiguration } from "./turn-configuration";

const STALE_CHAT_PICK_MESSAGE =
  "The chat changed before the model was saved. Pick the model again.";

export interface AgentChatModelOptions {
  sessionManager: ObsidianSessionManager;
  turns: AgentTurnConfiguration;
  getSettings: () => AgenticChatSettings;
  hasAgent: () => boolean;
  isTurnInFlight: () => boolean;
  applyConfiguration: () => void;
  notifyChange: () => void;
}

/** Owns one chat's stored model/effort, fallback notices, and next-turn writes. */
export class AgentChatModel {
  private readonly fallbackNoticed = new Set<string>();
  /** A model/effort change arrived mid-turn; apply it once the turn ends. */
  private configurationPending = false;

  constructor(private readonly options: AgentChatModelOptions) {}

  getActiveProvider(): ProviderId {
    return this.options.turns.getActiveProvider();
  }

  getActiveModelId(): string {
    return this.options.turns.getActiveModelId();
  }

  getActiveThinkingLevel(): ThinkingChoice {
    return this.options.turns.getActiveThinkingLevel();
  }

  getActiveThinkingLabel(): string {
    return this.options.turns.getActiveThinkingLabel();
  }

  getActiveModelCapabilities(): ModelCapabilities {
    return this.options.turns.getActiveModelCapabilities();
  }

  getActiveThinkingLevels(): ThinkingChoice[] {
    return this.options.turns.getActiveThinkingLevels();
  }

  /** The chat's model wiring for the next turn. */
  activeContext(): ActiveChatModelContext {
    return {
      provider: this.getActiveProvider(),
      modelConfig: this.options.turns.modelConfigForTurn(),
      thinkingLevel: this.options.turns.getActiveThinkingSelection(),
    };
  }

  observabilityContext(): { provider: string; modelId: string; thinkingLevel: string } {
    return {
      provider: this.getActiveProvider(),
      modelId: this.getActiveModelId(),
      thinkingLevel: this.getActiveThinkingLevel(),
    };
  }

  /**
   * Change only this chat's provider/model. A running turn keeps the model it
   * started with; the next turn reads the new `model_change` entry.
   */
  async setActiveModel(provider: ProviderId, modelId: string, initialize: () => Promise<void>): Promise<void> {
    await this.initializeForWrite(initialize);
    const current = this.options.sessionManager.storedModelSelection().model;
    if (current?.provider !== provider || current.modelId !== modelId) {
      await this.options.sessionManager.appendModelChange(provider, modelId);
    }
    this.applyConfigurationIfIdle();
    this.noticeFallback();
    this.options.notifyChange();
  }

  /** Change only this chat's reasoning effort (`thinking_level_change`). */
  async setActiveThinkingLevel(level: ThinkingChoice, initialize: () => Promise<void>): Promise<void> {
    await this.initializeForWrite(initialize);
    if (this.options.sessionManager.storedModelSelection().thinkingLevel !== level) {
      await this.options.sessionManager.appendThinkingLevelChange(level);
    }
    this.applyConfigurationIfIdle();
    this.options.notifyChange();
  }

  /**
   * Wait for the session to be live, then refuse a write aimed at the chat
   * that was active before the wait if a swap changed it. A fresh tab with no
   * session yet has nothing to compare, so its pick goes to the new session.
   */
  private async initializeForWrite(initialize: () => Promise<void>): Promise<void> {
    const manager = this.options.sessionManager;
    const sessionPath = manager.getActiveSessionPath();
    const conversationGeneration = manager.getConversationGeneration();
    await initialize();
    if (sessionPath === null) return;
    if (
      manager.getActiveSessionPath() !== sessionPath ||
      manager.getConversationGeneration() !== conversationGeneration
    ) {
      throw new Error(STALE_CHAT_PICK_MESSAGE);
    }
  }

  /** Hook for AgentService.notifyChange: apply a pending change and show any fallback notice. */
  beforeNotifyChange(): void {
    if (this.configurationPending && this.options.hasAgent() && !this.options.isTurnInFlight()) {
      this.configurationPending = false;
      this.options.applyConfiguration();
    }
    this.noticeFallback();
  }

  private applyConfigurationIfIdle(): void {
    if (!this.options.hasAgent()) return;
    if (this.options.isTurnInFlight()) {
      this.configurationPending = true;
      return;
    }
    this.configurationPending = false;
    this.options.applyConfiguration();
  }

  private noticeFallback(): void {
    const selection: ResolvedChatModel = this.options.turns.getActiveModelSelection();
    const text = modelFallbackNotice(selection);
    if (!text || !selection.fallback) return;
    const sessionKey = this.options.sessionManager.getActiveSessionPath() ?? "";
    noticeOnce(
      this.fallbackNoticed,
      `${sessionKey}|${selection.fallback.provider}|${selection.fallback.modelId}|${selection.provider}|${selection.modelId}`,
      text,
    );
  }
}
