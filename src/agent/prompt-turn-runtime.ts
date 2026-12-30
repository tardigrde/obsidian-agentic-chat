import { ledgerSpent } from "./spend-ledger";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { activeModelId, type AgenticChatSettings } from "../settings-schema";
import type { ProviderId } from "../llm/models";
import type { AgentConversation } from "./conversation";
import type { AgentSessionLocalState } from "./session-local-state";
import { promptRunBlockReason } from "./turn-control";

/** `waiting` are subagent reports drained for this turn once it is accepted. */
export type PromptTurnRun = (agent: Agent, waiting: AgentMessage[]) => Promise<void>;

/** Shared UX text for every stale-session guard on the prompt path. */
export const SESSION_CHANGED_MESSAGE =
  "The session changed while preparing this turn. Send the message again.";

export interface AgentPromptTurnRuntimeOptions {
  /** The live agent a turn runs on, refreshed against current settings before each turn. */
  conversation: Pick<AgentConversation, "requireAgent" | "refreshConfiguration">;
  /** Where a blocked, stale, or failed turn reports its error. */
  errors: Pick<AgentSessionLocalState, "clearError" | "setError" | "setErrorMessage">;
  getSettings: () => AgenticChatSettings;
  getActiveModelId?: () => string;
  getActiveProvider?: () => ProviderId;
  hasApiKey: () => boolean;
  getLostProfile?: () => string | undefined;
  getSessionCostUsd: () => number;
  /**
   * Compact the transcript when it is due. Resolves with a message when the
   * saved transcript was compacted but the live one could not follow, so the
   * turn must not run on it.
   */
  maybeCompact: (signal?: AbortSignal) => Promise<string | undefined | void>;
  /** The conversation token, sampled before turn preparation. */
  sessionToken?: () => number;
  /** Called once an accepted turn starts, after the synchronous in-flight guard. */
  onTurnStart?: () => void;
  notifyChange: () => void;
  /** Reports waiting for the next prompt (send, steer, slash/command): drained once this turn is accepted. */
  takeWaitingReports?: () => AgentMessage[];
}

/**
 * Owns one prompt turn's control flow. AgentService stays responsible for the
 * public API; this class owns the sequence around a turn.
 */
export class AgentPromptTurnRuntime {
  /** The accepted turn, until its run settles; aborting it ends the preparation. Null when idle. */
  private turn: AbortController | null = null;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(private readonly options: AgentPromptTurnRuntimeOptions) {}

  /** Stop pressed before the model run: end discovery and skip the turn. */
  cancelPreparation(): void {
    this.turn?.abort();
  }

  /** True from the moment a turn is accepted until its run settles. */
  isInFlight(): boolean {
    return this.turn !== null;
  }

  /** Stop waiting for a turn that ignored its stop: its chat is gone, and a late end changes nothing here. */
  abandon(): void {
    this.turn = null;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  /** Resolve once no turn is starting or running. Used by internal continuations. */
  async waitForIdle(): Promise<void> {
    if (!this.turn) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  async run(run: PromptTurnRun, expectedSessionToken?: number): Promise<void> {
    const blockReason = this.blockReason();
    if (blockReason) {
      this.options.errors.setErrorMessage(blockReason);
      this.options.notifyChange();
      return;
    }

    // Synchronous guard: `isStreaming` only flips once prompt() starts, so two
    // sends could both pass the pre-flight check and race into `agent.prompt()`.
    if (this.turn) {
      const message = "A turn is already starting. Wait for it to finish before sending another message.";
      this.options.errors.setErrorMessage(message);
      this.options.notifyChange();
      return;
    }
    const preparation = new AbortController();
    this.turn = preparation;
    this.options.onTurnStart?.();
    const sessionToken = expectedSessionToken ?? this.options.sessionToken?.();
    try {
      if (
        expectedSessionToken !== undefined &&
        this.options.sessionToken !== undefined &&
        this.options.sessionToken() !== expectedSessionToken
      ) {
        this.sessionChanged();
        return;
      }
      try {
        await this.options.conversation.refreshConfiguration(preparation.signal);
      } catch (error) {
        // Stop during discovery ends the turn quietly; any other failure is the turn's error.
        if (preparation.signal.aborted) return;
        // A failed settings/skills refresh is the turn's error, not an unhandled rejection.
        this.options.errors.setError(error);
        this.options.notifyChange();
        return;
      }
      if (preparation.signal.aborted) return;
      const compactionError = await this.options.maybeCompact(preparation.signal);
      if (preparation.signal.aborted) return;
      if (sessionToken !== undefined && this.options.sessionToken?.() !== sessionToken) {
        this.sessionChanged();
        return;
      }
      if (compactionError) {
        this.options.errors.setErrorMessage(compactionError);
        this.options.notifyChange();
        return;
      }
      const waiting = this.options.takeWaitingReports?.() ?? [];
      try {
        this.options.errors.clearError();
        this.options.notifyChange();
        await run(this.options.conversation.requireAgent(), waiting);
      } catch (error) {
        if (this.turn === preparation) this.options.errors.setError(error);
      } finally {
        this.options.notifyChange();
      }
    } finally {
      if (this.turn === preparation) this.abandon();
      // Repaint after the turn clears (aborted preparation or turn end).
      this.options.notifyChange();
    }
  }

  private sessionChanged(): void {
    this.options.errors.setErrorMessage(SESSION_CHANGED_MESSAGE);
    this.options.notifyChange();
  }

  blockReason(): string | undefined {
    const settings = this.options.getSettings();
    return promptRunBlockReason({
      isStreaming: this.options.conversation.requireAgent().state.isStreaming,
      hasApiKey: this.options.hasApiKey(),
      lostProfile: this.options.getLostProfile?.(),
      modelId: this.options.getActiveModelId?.() ?? activeModelId(settings),
      provider: this.options.getActiveProvider?.() ?? settings.provider,
      spendCapUsd: settings.notifications.costCapUsd,
      sessionCostUsd: this.options.getSessionCostUsd(),
      totalCapUsd: settings.notifications.totalCapUsd,
      totalSpentUsd: ledgerSpent(settings.spendLedger),
    });
  }
}
