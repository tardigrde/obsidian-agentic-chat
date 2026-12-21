import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgenticChatSettings } from "../settings-schema";
import { errorMessage } from "../utils/errors";
import type { AgentActionAuditRecorder } from "./action-audit-log";
import { checkCompactionDue, estimateContextUsage } from "./compaction";
import { automaticCompactionConfig } from "./compaction-runtime";
import type { AgentCompactionRuntime, AgentCompactionRunResult, AgentCompactionSkipReason } from "./compaction-runtime";
import type { AgentModel } from "../llm/models";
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
  | {
      compacted: false;
      message: string;
      /** Why the pass was skipped, when it reached the runtime. */
      reason?: AgentCompactionSkipReason;
      /** Billed cost of the discarded summary calls of this pass. */
      costUsd?: number;
    };

const NOT_LIVE_HINT = "Reload the session to continue from the compacted transcript.";

export interface AgentConversationCompactionOptions {
  getAgent: () => Agent | null;
  getSettings: () => AgenticChatSettings;
  session: Pick<AgentSessionActions, "getSessionToken" | "getBinding">;
  runtime: Pick<AgentCompactionRuntime, "compact" | "compactWithResult"> &
    Partial<Pick<AgentCompactionRuntime, "compactFor" | "isAborted">>;
  audit: Pick<AgentActionAuditRecorder, "record">;
  /** Non-transcript load (system prompt, tool schemas, reserve), as the context bar counts it. */
  getOverheadTokens: () => number;
  /** Surface a failure that leaves the conversation unusable until it is reloaded. */
  setError: (message: string) => void;
  /** One-time user notice when automatic compaction backs off (A06-M8). */
  notify?: (message: string) => void;
  /** Ask the UI to refresh after an automatic compaction saved a card/result. */
  notifyChange?: () => void;
}

/**
 * The two ways a conversation is compacted: `/compact` and the automatic pass
 * before a turn. Both read the live transcript, run one pass of the compaction
 * runtime, and let the session queue land the result. This class owns what
 * differs: the audit pair and the result text of a manual pass, and the rule
 * that an automatic pass never fails the pending prompt.
 */
export class AgentConversationCompaction {
  /** After a failed or no-gain automatic pass, wait for transcript growth (A06-M8). */
  private autoBackoff?: { token: number; retryAboveTokens: number };
  private noticedBackoffToken?: number;

  constructor(private readonly options: AgentConversationCompactionOptions) {}

  /** User-triggered compaction of an idle conversation, optionally guided by instructions. */
  async runManual(customInstructions?: string, signal?: AbortSignal): Promise<ManualCompactionResult> {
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
        signal,
        model: agent.state.model as AgentModel | undefined,
        thinkingLevel: agent.state.thinkingLevel,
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
    if (result.status === "skipped") return await this.finishManualSkip(result, stats, overheadTokens);
    // The audit pair belongs to the session it started in. A swap that queued
    // behind the commit has already moved on; do not record the end there.
    if (this.options.session.getSessionToken() !== sessionToken) {
      return { compacted: false, message: "Nothing compacted. The active session changed while compacting." };
    }
    this.clearAutoBackoff();
    return await this.finishManualCompacted(result.messages, stats, overheadTokens);
  }

  private async finishManualSkip(
    result: Extract<AgentCompactionRunResult, { status: "skipped" }>,
    stats: { messageCount: number; userTurns: number; estimatedTokens: number; contextWindow: number; hasInstructions: boolean },
    overheadTokens: number,
  ): Promise<ManualCompactionResult> {
    await this.recordAudit({
      category: "compaction",
      action: "end",
      trigger: "manual",
      timestamp: new Date().toISOString(),
      status: "skipped",
      reason: result.reason,
      message: result.message,
      ...stats,
      ...(result.beforeTokens !== undefined ? { estimatedTokens: result.beforeTokens } : {}),
      ...(result.afterTokens !== undefined ? { conversationAfterTokens: result.afterTokens } : {}),
      overheadTokens,
      ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
    });
    return {
      compacted: false,
      message: result.message,
      reason: result.reason,
      ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
    };
  }

  private async finishManualCompacted(
    messages: AgentMessage[],
    stats: { messageCount: number; userTurns: number; estimatedTokens: number; contextWindow: number; hasInstructions: boolean },
    overheadTokens: number,
  ): Promise<ManualCompactionResult> {
    // The rewrite carries existing audit entries over, so the start event
    // recorded above survives; record only the matching end event.
    const conversationAfterTokens = estimateContextUsage(messages);
    await this.recordAudit({
      category: "compaction",
      action: "end",
      trigger: "manual",
      timestamp: new Date().toISOString(),
      status: "compacted",
      replacementMessageCount: messages.length,
      ...stats,
      conversationAfterTokens,
      overheadTokens,
    });
    return {
      compacted: true,
      // The transcript numbers are what compaction can change; the fixed part
      // is reported separately so `23,678 -> 23,678` cannot hide in the total.
      conversationBeforeTokens: stats.estimatedTokens,
      conversationAfterTokens,
      overheadTokens,
      contextWindow: stats.contextWindow,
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
    const messages = conversationMessages(agent.state.messages);
    const contextWindow = agent.state.model?.contextWindow ?? 0;
    const overheadTokens = this.options.getOverheadTokens();
    if (this.isAutoBackedOff(this.options.session.getSessionToken(), messages, overheadTokens, contextWindow)) return false;
    return (
      checkCompactionDue(
        messages,
        contextWindow,
        automaticCompactionConfig(this.options.getSettings()),
        overheadTokens,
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
    const token = this.options.session.getSessionToken();
    const messages: AgentMessage[] = conversationMessages(agent.state.messages);
    const contextWindow = agent.state.model?.contextWindow ?? 0;
    const overheadTokens = this.options.getOverheadTokens();
    if (this.isAutoBackedOff(token, messages, overheadTokens, contextWindow)) return undefined;
    const runOptions = {
      overheadTokens,
      signal,
      model: agent.state.model as AgentModel | undefined,
      thinkingLevel: agent.state.thinkingLevel,
    };
    const stats = {
      messageCount: messages.length,
      userTurns: messages.filter((message) => message.role === "user").length,
      estimatedTokens: estimateContextUsage(messages),
      contextWindow,
    };
    let result: AgentCompactionRunResult;
    try {
      if (this.options.runtime.compactFor) {
        result = await this.options.runtime.compactFor(token, messages, contextWindow, runOptions);
      } else {
        const compacted = await this.options.runtime.compact(messages, contextWindow, runOptions);
        result = compacted
          ? { status: "compacted", messages: compacted }
          : { status: "skipped", reason: "no_plan", message: "" };
      }
    } catch (error) {
      if (error instanceof CompactionNotLiveError) {
        return (
          "Compaction rewrote the saved session, but the live conversation could not be replaced. " + NOT_LIVE_HINT
        );
      }
      // A session change cancels this pass; it is not a compaction failure.
      if (/^The session changed|^Session changed/i.test(errorMessage(error))) return undefined;
      // Compaction is an optimization; never let it break the pending prompt.
      // A Stop is the user's choice, not a failure: no notice, no backoff (RW-2).
      if (signal?.aborted) return undefined;
      this.backOff(token, messages, overheadTokens, contextWindow, "failed");
      return undefined;
    }
    // A pass that ends after the user switched conversations records nothing in the new one.
    if (this.options.session.getSessionToken() !== token) return undefined;
    if (result.status === "compacted") {
      this.clearAutoBackoff();
      await this.recordAudit({
        category: "compaction",
        action: "end",
        trigger: "auto",
        timestamp: new Date().toISOString(),
        status: "compacted",
        replacementMessageCount: result.messages.length,
        ...stats,
        conversationAfterTokens: estimateContextUsage(result.messages),
        overheadTokens,
      });
      this.options.notifyChange?.();
      return undefined;
    }
    if (autoAuditSkip(result.reason)) {
      await this.recordAudit({
        category: "compaction",
        action: "end",
        trigger: "auto",
        timestamp: new Date().toISOString(),
        status: "skipped",
        reason: result.reason,
        message: result.message,
        ...stats,
        ...(result.beforeTokens !== undefined ? { estimatedTokens: result.beforeTokens } : {}),
        ...(result.afterTokens !== undefined ? { conversationAfterTokens: result.afterTokens } : {}),
        overheadTokens,
        ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      });
      if (!signal?.aborted && result.reason !== "aborted") this.options.notifyChange?.();
    }
    const kind = backoffKind(result.reason);
    if (kind && !signal?.aborted) this.backOff(token, messages, overheadTokens, contextWindow, kind);
    return undefined;
  }

  private backOff(
    token: number,
    messages: AgentMessage[],
    overheadTokens: number,
    contextWindow: number,
    kind: "failed" | "no_gain",
  ): void {
    const loadTokens = estimateContextUsage(messages) + overheadTokens;
    this.autoBackoff = {
      token,
      retryAboveTokens: loadTokens + Math.max(1_000, Math.floor(contextWindow * 0.05)),
    };
    if (this.noticedBackoffToken === token) return;
    this.noticedBackoffToken = token;
    this.options.notify?.(
      kind === "no_gain"
        ? "Auto-compaction did not shrink the conversation. It will try again after the conversation grows; run /compact to try now."
        : "Auto-compaction failed. It will try again after the conversation grows; run /compact to try now.",
    );
  }

  private isAutoBackedOff(
    token: number,
    messages: AgentMessage[],
    overheadTokens: number,
    _contextWindow: number,
  ): boolean {
    if (!this.autoBackoff || this.autoBackoff.token !== token) {
      this.autoBackoff = undefined;
      this.noticedBackoffToken = undefined;
      return false;
    }
    const loadTokens = estimateContextUsage(messages) + overheadTokens;
    if (loadTokens > this.autoBackoff.retryAboveTokens) {
      this.autoBackoff = undefined;
      this.noticedBackoffToken = undefined;
      return false;
    }
    return true;
  }

  private clearAutoBackoff(): void {
    this.autoBackoff = undefined;
    this.noticedBackoffToken = undefined;
  }
}

/** The skip reasons that back automatic compaction off; a Stop never does (RW-2). */
function backoffKind(reason: string): "failed" | "no_gain" | undefined {
  if (reason === "no_gain") return "no_gain";
  return reason === "summary_failed" || reason === "summary_empty" || reason === "missing_api_key" ? "failed" : undefined;
}

/** Automatic passes whose outcome is worth a saved chat card (or its audit record). */
function autoAuditSkip(reason: string): boolean {
  return reason === "no_gain" || reason === "summary_failed" || reason === "summary_empty" || reason === "aborted";
}
