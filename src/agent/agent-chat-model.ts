import type { AgentEvent, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ThinkingChoice } from "../constants";
import type { ModelCapabilities } from "../llm/capabilities";
import { resolveTurnModel, type AgentModel, type ModelConfig, type ProviderId } from "../llm/models";
import { profileName } from "../profile-settings";
import type { ObsidianSessionManager } from "../session/session-manager";
import type { AgenticChatSettings } from "../settings-schema";
import { noticeOnce } from "../ui/notifications";
import {
  lostProfileMessage,
  storedModelFor,
  type ActiveChatModelContext,
  type ResolvedChatModel,
} from "./chat-model";
import type { AgentTurnConfiguration } from "./turn-configuration";

type ObservabilityModel = { provider: string; modelId: string; thinkingLevel: ThinkingChoice };

const STALE_CHAT_PICK_MESSAGE =
  "The chat changed before the model was saved. Pick the model again.";

/** The chat a write is aimed at: its session file and conversation generation. */
export interface ChatBinding {
  sessionPath: string | null;
  conversationGeneration: number;
}

/** The model profile a chat uses (#673). */
export interface ActiveProfile {
  id: string;
  name?: string;
  /** Why the chat cannot send with it, for the user. Undefined when it works. */
  lost?: string;
}

export interface AgentChatModelOptions {
  sessionManager: ObsidianSessionManager;
  turns: AgentTurnConfiguration;
  getSettings: () => AgenticChatSettings;
  hasAgent: () => boolean;
  isTurnInFlight: () => boolean;
  applyConfiguration: () => void;
  notifyChange: () => void;
}

/** Owns one chat's stored model/effort, the lost-profile notice, and next-turn writes. */
export class AgentChatModel {
  private readonly lostProfileNoticed = new Set<string>();
  /** A model/effort change arrived mid-turn; apply it once the turn ends. */
  private configurationPending = false;
  /** The model the running turn started with; audit, compaction, and subagents read it. */
  private turnSnapshot: { context: ActiveChatModelContext; observability: ObservabilityModel } | null = null;

  constructor(private readonly options: AgentChatModelOptions) {}

  getActiveProvider(): ProviderId {
    return this.options.turns.getActiveProvider();
  }

  getActiveModelId(): string {
    return this.options.turns.getActiveModelId();
  }

  getActiveProfile(): ActiveProfile {
    const { profileId, lost } = this.options.turns.getActiveModelSelection();
    return { id: profileId, name: profileName(this.options.getSettings(), profileId), lost: lost && lostProfileMessage(lost) };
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

  /** A turn started: freeze its model until the turn ends, so a pick mid-turn waits for the next turn. */
  noteAgentEvent(event: AgentEvent): void {
    if (event.type === "agent_start") {
      this.turnSnapshot ??= { context: this.nextContext(), observability: this.nextObservability() };
      this.pinEmptyModelSelection(this.turnSnapshot.context.modelConfig);
    }
  }

  private pinEmptyModelSelection(config: ModelConfig): void {
    const stored = this.options.sessionManager.storedModelSelection().model;
    const modelId = config.modelId.trim();
    if (!stored || stored.modelId.trim() || !modelId) return;
    const profileId = config.profileId ?? stored.profile ?? config.provider;
    try {
      const next = storedModelFor(this.options.getSettings(), profileId, modelId);
      void this.options.sessionManager.appendModelChange(next.provider, modelId, next.profile).catch((error: unknown) => {
        console.warn("Agentic chat: could not pin active model id", error);
      });
    } catch {
      // Profile disappeared concurrently; leave session as-is.
    }
  }

  /** The running turn's model/effort bits for the live parent agent configuration. */
  buildModelForTurn(settings: AgenticChatSettings = this.options.getSettings()): AgentModel {
    const turn = this.runningTurn();
    return turn
      ? resolveTurnModel(turn.context.modelConfig, turn.context.thinkingLevel).model
      : this.options.turns.buildModelForTurn(settings);
  }

  thinkingLevelForTurn(settings: AgenticChatSettings = this.options.getSettings()): ThinkingLevel {
    const turn = this.runningTurn();
    return turn
      ? resolveTurnModel(turn.context.modelConfig, turn.context.thinkingLevel).level
      : this.options.turns.thinkingLevelForTurn(settings);
  }

  /** Parent-agent configuration view that keeps a running turn on its starting model and effort. */
  turnConfiguration(): Pick<AgentTurnConfiguration, "buildModelForTurn" | "getActiveModelId" | "thinkingLevelForTurn"> {
    return {
      buildModelForTurn: (settings) => this.buildModelForTurn(settings),
      getActiveModelId: () => this.activeContext().modelConfig.modelId,
      thinkingLevelForTurn: (settings) => this.thinkingLevelForTurn(settings),
    };
  }

  /** The running turn's model wiring, else the chat's model for the next turn. */
  activeContext(): ActiveChatModelContext {
    return this.runningTurn()?.context ?? this.nextContext();
  }

  observabilityContext(): ObservabilityModel {
    return this.runningTurn()?.observability ?? this.nextObservability();
  }

  /** The chat this tab shows now; pass it to a write that waits (a model list fetch). */
  chatBinding(): ChatBinding {
    const manager = this.options.sessionManager;
    return { sessionPath: manager.getActiveSessionPath(), conversationGeneration: manager.getConversationGeneration() };
  }

  private runningTurn(): { context: ActiveChatModelContext; observability: ObservabilityModel } | null {
    if (!this.options.isTurnInFlight()) {
      this.turnSnapshot = null;
      return null;
    }
    this.turnSnapshot ??= { context: this.nextContext(), observability: this.nextObservability() };
    return this.turnSnapshot;
  }

  private nextContext(): ActiveChatModelContext {
    return {
      provider: this.getActiveProvider(),
      modelConfig: this.options.turns.modelConfigForTurn(),
      thinkingLevel: this.options.turns.getActiveThinkingSelection(),
    };
  }

  private nextObservability(): ObservabilityModel {
    return {
      provider: this.getActiveProvider(),
      modelId: this.getActiveModelId(),
      thinkingLevel: this.getActiveThinkingLevel(),
    };
  }

  /**
   * Change only this chat's profile and model. A running turn keeps the model it
   * started with; the next turn reads the new `model_change` entry.
   */
  async setActiveModel(
    profileId: string,
    modelId: string,
    initialize: () => Promise<void>,
    binding: ChatBinding = this.chatBinding(),
  ): Promise<void> {
    await this.initializeForWrite(initialize, binding);
    // Looked up after the wait: the profile can be deleted while a list loads.
    const next = storedModelFor(this.options.getSettings(), profileId, modelId);
    const stored = this.options.sessionManager.storedModelSelection();
    const current = stored.model;
    const profileChanged = current?.provider !== next.provider || current?.profile !== next.profile;
    const legacyThinking = stored.thinkingLevel === undefined && profileChanged ? this.options.turns.getActiveThinkingSelection() : undefined;
    if (current?.provider !== next.provider || current.modelId !== modelId || current.profile !== next.profile) {
      await this.options.sessionManager.appendModelChange(next.provider, modelId, next.profile);
    }
    if (legacyThinking !== undefined) {
      await this.options.sessionManager.appendThinkingLevelChange(legacyThinking);
    }
    this.applyConfigurationIfIdle();
    this.noticeLostProfile();
    this.options.notifyChange();
  }

  /** Change only this chat's reasoning effort (`thinking_level_change`). */
  async setActiveThinkingLevel(level: ThinkingChoice, initialize: () => Promise<void>): Promise<void> {
    await this.initializeForWrite(initialize, this.chatBinding());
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
  private async initializeForWrite(initialize: () => Promise<void>, binding: ChatBinding): Promise<void> {
    const manager = this.options.sessionManager;
    const { sessionPath, conversationGeneration } = binding;
    await initialize();
    if (sessionPath === null) return;
    if (
      manager.getActiveSessionPath() !== sessionPath ||
      manager.getConversationGeneration() !== conversationGeneration
    ) {
      throw new Error(STALE_CHAT_PICK_MESSAGE);
    }
  }

  /** Hook for AgentService.notifyChange: apply a pending change and show a lost-profile notice. */
  beforeNotifyChange(): void {
    // A turn that ended drops its frozen model, so the next turn's preparation reads the chat's model.
    this.runningTurn();
    if (this.configurationPending && this.options.hasAgent() && !this.options.isTurnInFlight()) {
      this.configurationPending = false;
      this.options.applyConfiguration();
    }
    this.noticeLostProfile();
  }

  applyConfigurationIfIdle(): void {
    if (!this.options.hasAgent()) return;
    if (this.options.isTurnInFlight()) {
      this.configurationPending = true;
      return;
    }
    this.configurationPending = false;
    this.options.applyConfiguration();
  }

  private noticeLostProfile(): void {
    const selection: ResolvedChatModel = this.options.turns.getActiveModelSelection();
    if (!selection.lost) return;
    const sessionKey = this.options.sessionManager.getActiveSessionPath() ?? "";
    noticeOnce(this.lostProfileNoticed, `${sessionKey}|${selection.profileId}|${selection.lost.reason}`, `Agentic Chat: ${lostProfileMessage(selection.lost)}`);
  }
}
