import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgenticChatSettings } from "../settings-schema";
import { errorMessage } from "../utils/errors";
import type { AgentActionAuditRecorder } from "./action-audit-log";
import { checkCompactionDue, estimateContextUsage } from "./compaction";
import { automaticCompactionConfig } from "./compaction-runtime";
import type { AgentCompactionRuntime, AgentCompactionRunResult } from "./compaction-runtime";
import { conversationMessages } from "./conversation-messages";
import { CompactionNotLiveError, type AgentSessionActions } from "./session-actions";

export type ManualCompactionResult =
  | {
      compacted: true;
      /** Transcript-only tokens before and after; the fixed request overhead is separate. */
      conversationBeforeTokens: number;
      conversationAfterTokens: number;
      /** System prompt, tool schemas, and reply reserve: unchanged by compaction. */
      overheadTokens: number;
      contextWindow: number;
    }
  | { compacted: false; message: string };

const NOT_LIVE_HINT = "Reload the session to continue from the compacted transcript.";

export interface AgentConversationCompactionOptions {
  getAgent: () => Agent | null;
  getSettings: () => AgenticChatSettings;
  session: Pick<AgentSessionActions, "getSessionToken" | "getBinding">;
  runtime: Pick<AgentCompactionRuntime, "compact" | "compactWithResult"> & { isAborted?: () => boolean };
  audit: Pick<AgentActionAuditRecorder, "record">;
  /** Non-transcript load (system prompt, tool schemas, reserve), as the context bar counts it. */
  getOverheadTokens: () => number;
  /** Surface a failure that leaves the conversation unusable until it is reloaded. */
  setError: (message: string) => void;
}

/**
 * The two ways a conversation is compacted: `/compact` and the automatic pass
 * before a turn. Both read the live transcript, run one pass of the compaction
 * runtime, and let the session queue land the result. This class owns what
 * differs: the audit pair and the result text of a manual pass, and the rule
 * that an automatic pass never fails the pending prompt.
 */
export class AgentConversationCompaction {
  constructor(private readonly options: AgentConversationCompactionOptions) {}

  /** User-triggered compaction of an idle conversation, optionally guided by instructions. */
  async runManual(customInstructions?: string): Promise<ManualCompactionResult> {
    const agent = this.options.getAgent();
    if (!agent) return { compacted: false, message: "Nothing compacted. No active conversation is loaded." };
    if (this.isClosed()) {
      return { compacted: false, message: "Nothing compacted. The conversation was closed before compaction started." };
    }
    // Compact the conversation only. pi's system message stays as agent state,
    // and the replacement agent re-seeds it from the current system prompt.
    const messages = conversationMessages(agent.state.messages);
    const sessionToken = this.options.session.getSessionToken();
    const binding = this.options.session.getBinding();
    const contextWindow = agent.state.model?.contextWindow ?? 0;
    const overheadTokens = this.options.getOverheadTokens();
    const instructions = customInstructions?.trim() || undefined;
    const stats = {
      messageCount: messages.length,
      userTurns: messages.filter((message) => message.role === "user").length,
      estimatedTokens: estimateContextUsage(messages),
      contextWindow,
      hasInstructions: Boolean(instructions),
    };
    const startAuditError = await this.recordAudit({
      category: "compaction",
      action: "start",
      trigger: "manual",
      timestamp: new Date().toISOString(),
      ...stats,
    });
    if (startAuditError !== undefined) {
      return {
        compacted: false,
        message: `Nothing compacted. The compaction audit could not be saved: ${startAuditError}`,
      };
    }
    if (this.options.session.getSessionToken() !== sessionToken) {
      return {
        compacted: false,
        message: "Nothing compacted. The active session changed before compaction started.",
      };
    }
    if (this.isClosed()) {
      return { compacted: false, message: "Nothing compacted. The conversation was closed before compaction started." };
    }
    let result: AgentCompactionRunResult;
    try {
      result = await this.options.runtime.compactWithResult(messages, contextWindow, {
        force: true,
        overheadTokens,
        customInstructions: instructions,
        binding,
      });
    } catch (error) {
      if (error instanceof CompactionNotLiveError) {
        const message =
          "Compaction rewrote the saved session, but the live conversation could not be replaced: " +
          `${errorMessage(error.cause)}. ${NOT_LIVE_HINT}`;
        this.options.setError(message);
        return { compacted: false, message };
      }
      // A session change during summarization cancels the commit. Report it as
      // a normal manual-compaction result so `/compact` does not throw.
      return {
        compacted: false,
        message: `Nothing compacted. The active session changed while compacting: ${errorMessage(error)}`,
      };
    }
    if (this.isClosed()) {
      return {
        compacted: false,
        message: result.status === "skipped" ? result.message : "Nothing compacted. The active session changed while compacting.",
      };
    }
    if (result.status === "skipped") {
      await this.recordAudit({
        category: "compaction",
        action: "end",
        trigger: "manual",
        timestamp: new Date().toISOString(),
        status: "skipped",
        reason: result.reason,
        message: result.message,
        ...stats,
      });
      return { compacted: false, message: result.message };
    }
    // The audit pair belongs to the session it started in. A swap that queued
    // behind the commit has already moved on; do not record the end there.
    if (this.options.session.getSessionToken() !== sessionToken) {
      return {
        compacted: false,
        message: "Nothing compacted. The active session changed while compacting.",
      };
    }
    // The rewrite carries existing audit entries over, so the start event
    // recorded above survives; record only the matching end event.
    await this.recordAudit({
      category: "compaction",
      action: "end",
      trigger: "manual",
      timestamp: new Date().toISOString(),
      status: "compacted",
      replacementMessageCount: result.messages.length,
      ...stats,
    });
    return {
      compacted: true,
      // The transcript numbers are what compaction can change; the fixed part
      // is reported separately so `23,678 -> 23,678` cannot hide in the total.
      conversationBeforeTokens: stats.estimatedTokens,
      conversationAfterTokens: estimateContextUsage(result.messages),
      overheadTokens,
      contextWindow,
    };
  }

  /**
   * True when the next prompt's automatic pass would compact: the transcript
   * load is past the threshold (A06-M5). The UI uses it to skip context
   * dedupe, because a stub would point at a copy the compaction folds away.
   */
  isAutomaticDue(): boolean {
    const agent = this.options.getAgent();
    if (!agent || this.isClosed()) return false;
    return (
      checkCompactionDue(
        conversationMessages(agent.state.messages),
        agent.state.model?.contextWindow ?? 0,
        automaticCompactionConfig(this.options.getSettings()),
        this.options.getOverheadTokens(),
      ).reason === "due"
    );
  }

  /** A closed conversation or an aborted runtime never starts or records a compaction pass. */
  private isClosed(): boolean {
    return this.options.getAgent() === null || this.options.runtime.isAborted?.() === true;
  }

  /** The audit log is best effort: a failed write must not reject /compact (A06-M14). Returns the error text. */
  private async recordAudit(
    event: Parameters<AgentActionAuditRecorder["record"]>[0],
  ): Promise<string | undefined> {
    try {
      await this.options.audit.record(event);
      return undefined;
    } catch (error) {
      // The caller decides: a failed start stops before spending; a failed end still returns the result.
      return errorMessage(error);
    }
  }

  /**
   * Auto-compaction: when the transcript fills past the configured threshold,
   * summarize the older turns into a single message and keep the recent ones.
   * Best-effort: any failure before the rewrite (no key, summary error, write
   * error, session change) leaves the transcript untouched so a prompt is never
   * lost. Resolves with a message only when the rewrite landed but the live
   * transcript could not follow it; the pending turn must not run then.
   */
  async runAutomatic(signal?: AbortSignal): Promise<string | undefined> {
    const agent = this.options.getAgent();
    if (!agent) return undefined;
    if (signal?.aborted || this.isClosed()) return undefined;
    const messages: AgentMessage[] = conversationMessages(agent.state.messages);
    try {
      await this.options.runtime.compact(messages, agent.state.model?.contextWindow ?? 0, {
        overheadTokens: this.options.getOverheadTokens(),
        signal,
      });
    } catch (error) {
      if (error instanceof CompactionNotLiveError) {
        return (
          "Compaction rewrote the saved session, but the live conversation could not be replaced. " + NOT_LIVE_HINT
        );
      }
      // Compaction is an optimization; never let it break the pending prompt.
    }
    return undefined;
  }
}
