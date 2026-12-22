import { collectDroppedUsage } from "./session-usage";
import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { addUsage, emptyUsage } from "./usage";
import type { AgenticChatSettings } from "../settings-schema";
import {
  activeModelConfig,
  apiKeyForProvider,
  DEFAULT_COMPACTION_THRESHOLD_PERCENT,
} from "../settings-schema";
import { resolveTurnModel, type AgentModel } from "../llm/models";
import type { ActiveChatModelContext } from "./chat-model";
import { CompactionNotLiveError, type SessionBinding } from "./session-actions";
import { CompactionStoppedError } from "../session/session-rewrite";
import {
  DEFAULT_COMPACTION_CONFIG,
  buildSummaryMessage,
  collectCompactedChildRuns,
  collectCompactionManifest,
  estimateContextUsage,
  isSummaryMessage,
  planCompaction,
  type CompactionConfig,
} from "./compaction";
import { errorMessage } from "../utils/errors";
import { generateSummaryWithStream, type SummaryResult } from "./compaction-summary";
import { capSummaryForWindow, nextSummaryChunk, summaryInputBudget } from "./compaction-chunks";
import { compactionNoPlanMessage, linkedAbortController } from "./compaction-runtime-helpers";

const HTTP_REFERER = "https://github.com/tardigrde/obsidian-agentic-chat";
const X_TITLE = "Obsidian Agentic Chat";

/** Tokens reserved for the summarization prompt + its output during compaction. */
const COMPACTION_RESERVE_TOKENS = 16_384;

/**
 * Summarize a slice of transcript into compaction summary text. Injected for
 * tests; production calls the model through the same stream function used for
 * normal chat so requestUrl/proxy/retry behavior stays consistent.
 */
export type SummarizeFn = (
  messages: AgentMessage[],
  signal?: AbortSignal,
  customInstructions?: string,
  previousSummary?: string,
) => Promise<string>;

export interface AgentCompactionRuntimeOptionsForRun {
  /** Compact even when the transcript is below the automatic threshold. */
  force?: boolean;
  /**
   * Non-transcript context load (system prompt, tool schemas, response reserve),
   * added to the transcript for the threshold check so compaction agrees with
   * the context bar. The summarizer's own budgets are unaffected.
   */
  overheadTokens?: number;
  /** Optional user instructions to append to the summarization prompt. */
  customInstructions?: string;
  /** Session captured with the messages; defaults to the session at run start. */
  binding?: SessionBinding;
  /** Caller's Stop signal: aborts the in-flight summary request and prevents the commit. */
  signal?: AbortSignal;
  /** The turn's planned model and effort, so plan and summarizer share them (A06-M13). */
  model?: AgentModel;
  thinkingLevel?: ThinkingLevel;
  /** The conversation token for this pass; defaults to the session's current token. */
  sessionToken?: number;
}

/** Where a compaction pass lands its result: the session queue in production. */
export interface CompactionTarget {
  /** The session and generation the caller's messages were read from. */
  getBinding(): SessionBinding;
  /** The conversation token that keys one pass per session (A06-M4). */
  getSessionToken?: () => number;
  /**
   * Append the summary record and put `[summary, ...keep]` on the live agent.
   * `firstKeptIndex` is the index in the supplied transcript of the first
   * message entry retained verbatim; nothing before it is rewritten.
   */
  commitCompaction(messages: AgentMessage[], firstKeptIndex: number, binding: SessionBinding): Promise<void>;
  /** Persist all billed calls of one discarded pass, whose cost no summary carries, in one write. */
  appendCompactionUsages(usages: readonly Usage[], binding: SessionBinding): Promise<void>;
}

export type AgentCompactionSkipReason =
  | "missing_api_key"
  | "spend_cap"
  | "no_plan"
  | "busy"
  | "summary_empty"
  | "summary_failed"
  | "already_summarized"
  | "no_gain"
  | "aborted";

export type AgentCompactionRunResult =
  | { status: "compacted"; messages: AgentMessage[] }
  | {
      status: "skipped";
      reason: AgentCompactionSkipReason;
      message: string;
      costUsd?: number;
      beforeTokens?: number;
      afterTokens?: number;
    };

function costOfUsages(usages: readonly Usage[]): number {
  return usages.reduce((total, usage) => total + (usage.cost?.total ?? 0), 0);
}

const ABORTED_RESULT = { status: "skipped", reason: "aborted", message: "Compaction stopped. Nothing changed." } as const;

export interface AgentCompactionRuntimeOptions {
  getSettings: () => AgenticChatSettings;
  /** The chat's own model/effort; falls back to the settings default when absent. */
  getActiveModel?: () => ActiveChatModelContext;
  session: CompactionTarget;
  /** The turn stream function (retries, proxy, rejected fields). Required: compaction must never bypass it. */
  buildStreamFn: () => StreamFn;
  summarize?: SummarizeFn;
  /** Called once per summary model call as it ends, so its cost reaches the spend ledger (#627). */
  recordUsage: (usage: Usage) => void;
  /** Why a spend cap blocks a new billed call, if it does (#627). Checked before each summary call
   * with the cost earlier chunks of this pass already billed (`inFlightCostUsd`). */
  spendCapReason: (inFlightCostUsd?: number) => string | undefined;
}

/**
 * Runs one transcript compaction pass: plan, summarize, carry usage, then
 * commit the result through the session queue, which persists it and replaces
 * the live agent as one step. At most one pass is in flight.
 */
export class AgentCompactionRuntime {
  private readonly getSettings: () => AgenticChatSettings;
  private readonly getActiveModel: (() => ActiveChatModelContext) | undefined;
  private readonly session: CompactionTarget;
  private readonly buildStreamFn: () => StreamFn;
  private readonly injectedSummarize?: SummarizeFn;
  private readonly recordUsage: (usage: Usage) => void;
  private readonly spendCapReason: (inFlightCostUsd?: number) => string | undefined;
  /** One pass per session key: equivalent callers of that session share one run. */
  private readonly inFlight = new Map<string, Promise<AgentCompactionRunResult>>();
  /** Controllers for every in-flight pass; dispose aborts them so a closed tab cannot commit late. */
  private readonly abortControllers = new Set<AbortController>();
  /** Set once: a closed tab must not start a pass that began after dispose's first await. */
  private aborted = false;

  constructor(options: AgentCompactionRuntimeOptions) {
    this.getSettings = options.getSettings;
    this.getActiveModel = options.getActiveModel;
    this.session = options.session;
    this.buildStreamFn = options.buildStreamFn;
    this.injectedSummarize = options.summarize;
    this.recordUsage = options.recordUsage;
    this.spendCapReason = options.spendCapReason;
  }

  async compact(
    messages: AgentMessage[],
    contextWindow: number,
    options: AgentCompactionRuntimeOptionsForRun = {},
  ): Promise<AgentMessage[] | null> {
    const result = await this.compactWithResult(messages, contextWindow, options);
    return result.status === "compacted" ? result.messages : null;
  }

  async compactWithResult(
    messages: AgentMessage[],
    contextWindow: number,
    options: AgentCompactionRuntimeOptionsForRun = {},
  ): Promise<AgentCompactionRunResult> {
    if (this.aborted) {
      return { status: "skipped", reason: "summary_failed", message: "Nothing compacted. Summarization aborted." };
    }
    const binding = options.binding ?? this.session.getBinding();
    const token = options.sessionToken ?? this.session.getSessionToken?.();
    const key = token !== undefined ? `token:${token}` : `binding:${binding.expectedPath ?? ""}:${binding.expectedGeneration}`;
    // An automatic caller joins the running pass for its own session only
    // (A06-M4): another session starts its own pass. A manual `/compact` must
    // not join: its instructions and force flag belong to a different request,
    // and the joined pass would silently ignore them.
    const running = this.inFlight.get(key);
    if (running) {
      if (options.force || options.customInstructions?.trim()) {
        return {
          status: "skipped",
          reason: "busy",
          message: "A compaction is already running. Wait for it to finish, then run /compact again.",
        };
      }
      return running;
    }
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener("abort", forwardAbort, { once: true });
    this.abortControllers.add(controller);
    const run = this.performCompaction(messages, contextWindow, { ...options, signal: controller.signal, binding });
    this.inFlight.set(key, run);
    try {
      return await run;
    } finally {
      options.signal?.removeEventListener("abort", forwardAbort);
      this.abortControllers.delete(controller);
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    }
  }

  /** Run one pass keyed by the conversation token (A06-M4). */
  async compactFor(
    token: number,
    messages: AgentMessage[],
    contextWindow: number,
    options: AgentCompactionRuntimeOptionsForRun = {},
  ): Promise<AgentCompactionRunResult> {
    return this.compactWithResult(messages, contextWindow, { ...options, sessionToken: token });
  }

  /** Abort every active pass and keep this runtime closed: later starts and commits are skipped. */
  abort(): void {
    this.aborted = true;
    for (const controller of this.abortControllers) controller.abort();
  }

  /** True once dispose closed the owning service; no pass may start or write an audit. */
  isAborted(): boolean {
    return this.aborted;
  }

  private async performCompaction(
    messages: AgentMessage[],
    contextWindow: number,
    options: AgentCompactionRuntimeOptionsForRun,
  ): Promise<AgentCompactionRunResult> {
    if (options.signal?.aborted) {
      return { ...ABORTED_RESULT, costUsd: 0 };
    }
    // Summarization can take seconds and the user can switch sessions meanwhile.
    // Callers that captured a session with their messages pass it in so a swap
    // during their own pre-work cannot retarget this rewrite.
    const binding = options.binding ?? this.session.getBinding();
    const config = options.force
      ? // A manual pass folds the whole transcript except the latest turn. The
        // automatic keep budget would otherwise cut at the first user boundary
        // that fits, leaving most turns unsummarized at low load.
        { ...automaticCompactionConfig(this.getSettings()), enabled: true, thresholdFraction: 0, keepFraction: 0 }
      : automaticCompactionConfig(this.getSettings());
    const plan = planCompaction(messages, contextWindow, config, options.overheadTokens);
    if (!plan) {
      return {
        status: "skipped",
        reason: "no_plan",
        message: compactionNoPlanMessage(messages, contextWindow, config, options.overheadTokens),
      };
    }
    // A second manual pass must not spend a model call to rewrite its own
    // summary in place. With keepFraction 0 this happens when the only older
    // message left is an earlier summary.
    if (plan.summarize.every(isSummaryMessage)) {
      return {
        status: "skipped",
        reason: "already_summarized",
        message: "Nothing to compact. All older turns are already summarized; the latest turn stays verbatim.",
      };
    }
    const usages: Usage[] = [];
    let discarded = false;
    const discard = async (): Promise<void> => {
      if (discarded) return;
      discarded = true;
      await this.recordDiscardedSummaryUsage(usages, binding);
    };
    let summary: SummaryResult & { usages: Usage[] };
    let newMessages: AgentMessage[];
    let firstKeptIndex: number;
    try {
      summary = await this.summarizeForCompaction(
        plan.summarize,
        contextWindow,
        options.customInstructions,
        options.signal,
        options.model,
        options.thinkingLevel,
        usages,
      );
      if (options.signal?.aborted) {
        await discard();
        return { ...ABORTED_RESULT, costUsd: costOfUsages(usages) };
      }
      if (!summary.ok) {
        await discard();
        return { status: "skipped", reason: summary.reason, message: summary.message, costUsd: costOfUsages(usages) };
      }
      if (!summary.summary.trim()) {
        await discard();
        return {
          status: "skipped",
          reason: "summary_empty",
          message: "Nothing compacted. The summary request returned no text, so the transcript was left unchanged.",
          costUsd: costOfUsages(usages),
        };
      }
      // Carry the dropped turns' usage onto the summary message so the session
      // total is preserved on reload/rewind. Include usage already carried by an
      // earlier summary in this slice, so iterative compaction never loses it.
      const dropped = collectDroppedUsage(plan.summarize);
      // The summary calls are billed too: count them in this session's total (#627).
      if (summary.usage) addUsage(dropped, summary.usage);
      const manifest = collectCompactionManifest(plan.summarize);
      newMessages = [
        buildSummaryMessage(summary.summary, Date.now(), dropped, manifest, collectCompactedChildRuns(plan.summarize)),
        ...plan.keep,
      ];
      const beforeTokens = estimateContextUsage(messages);
      const afterTokens = estimateContextUsage(newMessages);
      // A summary that is as large as what it replaces would not free context;
      // leave the transcript untouched instead of reporting an unchanged load.
      if (afterTokens >= beforeTokens) {
        await discard();
        return {
          status: "skipped",
          reason: "no_gain",
          message:
            `Nothing compacted. The summary is not smaller than the conversation it would replace ` +
            `(${beforeTokens} → ${afterTokens} estimated tokens), so the transcript was left unchanged.`,
          costUsd: costOfUsages(usages),
          beforeTokens,
          afterTokens,
        };
      }
      firstKeptIndex = messages.length - plan.keep.length;
    } catch (error) {
      // Any thrown failure after a billed call still records the calls so far.
      await discard();
      throw error;
    }
    // The captured binding stops a swap, rewind, or rewrite during
    // summarization from landing this transcript on a different one. The session
    // appends a compaction record and never rewrites the old messages.
    try {
      await this.session.commitCompaction(newMessages, firstKeptIndex, { ...binding, signal: options.signal });
    } catch (error) {
      // An uncommitted summary (a Stop, a session change, a failed write) is still billed.
      // CompactionNotLiveError means the record landed, with its usage on the summary.
      if (!(error instanceof CompactionNotLiveError)) await discard();
      if (error instanceof CompactionStoppedError) return { ...ABORTED_RESULT, costUsd: costOfUsages(usages) };
      throw error;
    }
    return { status: "compacted", messages: newMessages };
  }

  /** Keep billed calls of a discarded pass in its session, once per call (#669). */
  private async recordDiscardedSummaryUsage(usages: readonly Usage[], binding: SessionBinding): Promise<void> {
    if (usages.length === 0) return;
    try {
      await this.session.appendCompactionUsages(usages, binding);
    } catch (error) {
      console.warn("Agentic Chat: could not save compaction spend; the conversation total may be low after a reload.", error);
    }
  }


  /**
   * Produce summary text for compaction. Tests inject a summarizer; production
   * summarizes through the same stream function as chat. The summary calls'
   * usage comes back summed, so the caller can count it in the session total;
   * each call's usage also goes to `recordUsage` as it ends.
   */
  private async summarizeForCompaction(
    messages: AgentMessage[],
    contextWindow: number,
    customInstructions?: string,
    signal?: AbortSignal,
    plannedModel?: AgentModel,
    thinkingLevel?: ThinkingLevel,
    usages: Usage[] = [],
  ): Promise<SummaryResult & { usages: Usage[] }> {
    const queue = [...messages];
    let previousSummary: string | undefined;
    let usage: Usage | undefined;
    while (queue.length > 0) {
      if (signal?.aborted) {
        return { ok: false, reason: "summary_failed", message: "Nothing compacted. Summarization aborted.", usage, usages };
      }
      const capReason = this.spendCapReason(usage?.cost.total ?? 0);
      if (capReason) return { ok: false, reason: "spend_cap", message: `Nothing compacted. ${capReason}`, usage, usages };
      const budget = summaryInputBudget(contextWindow, customInstructions, previousSummary);
      const chunk = nextSummaryChunk(queue, budget);
      const result = this.injectedSummarize
        ? await this.summarizeInjectedChunk(chunk, customInstructions, previousSummary, signal)
        : await this.summarizeModelChunk(chunk, customInstructions, previousSummary, signal, plannedModel, thinkingLevel);
      if (result.usage) {
        usages.push(result.usage);
        usage ??= emptyUsage();
        addUsage(usage, result.usage);
      }
      if (!result.ok) return { ...result, usage, usages };
      if (!result.summary.trim()) {
        return {
          ok: false,
          reason: "summary_empty",
          message: "Nothing compacted. The summary request returned no text, so the transcript was left unchanged.",
          usage,
          usages,
        };
      }
      previousSummary = capSummaryForWindow(result.summary, contextWindow);
    }
    return { ok: true, summary: previousSummary ?? "", usage, usages };
  }

  private async summarizeInjectedChunk(
    messages: AgentMessage[],
    customInstructions: string | undefined,
    previousSummary: string | undefined,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    // Bound the summary call so a hung request can't stall the user's prompt;
    // a Stop aborts it too.
    const { controller, dispose } = linkedAbortController(signal);
    try {
      return {
        ok: true,
        summary: await this.injectedSummarize!(messages, controller.signal, customInstructions, previousSummary),
      };
    } catch (error) {
      return {
        ok: false,
        reason: "summary_failed",
        message: `Nothing compacted. Summary request failed: ${errorMessage(error)}`,
      };
    } finally {
      dispose();
    }
  }

  private async summarizeModelChunk(
    messages: AgentMessage[],
    customInstructions: string | undefined,
    previousSummary: string | undefined,
    signal?: AbortSignal,
    plannedModel?: AgentModel,
    thinkingLevel?: ThinkingLevel,
  ): Promise<SummaryResult> {
    const settings = this.getSettings();
    const active = this.getActiveModel?.() ?? {
      provider: settings.provider,
      modelConfig: activeModelConfig(settings),
      thinkingLevel: settings.thinkingLevel,
    };
    try {
      // A planned pass keeps its own provider's key, even if the chat moved on.
      const provider = plannedModel?.provider ?? active.provider;
      const apiKey = apiKeyForProvider(settings, provider);
      if (!apiKey) {
        return {
          ok: false,
          reason: "missing_api_key",
          message: `Nothing compacted. No API key is available for ${provider}.`,
        };
      }
      const resolved = plannedModel
        ? { model: plannedModel, level: thinkingLevel ?? resolveTurnModel(active.modelConfig, active.thinkingLevel).level }
        : resolveTurnModel(active.modelConfig, active.thinkingLevel);
      // The stream runtime owns per-attempt timeouts and retries; no outer
      // timer aborts the caller's Stop signal before a retry can run (A06-M15).
      const result = await generateSummaryWithStream(
        messages,
        resolved.model,
        this.buildStreamFn(),
        COMPACTION_RESERVE_TOKENS,
        apiKey,
        { "HTTP-Referer": HTTP_REFERER, "X-Title": X_TITLE },
        signal,
        customInstructions,
        previousSummary,
        resolved.level,
      );
      if (result.usage) this.recordUsage(result.usage);
      return result;
    } catch (error) {
      return {
        ok: false,
        reason: "summary_failed",
        message: `Nothing compacted. Summary request failed: ${errorMessage(error)}`,
      };
    }
  }
}

/** Map the persisted (percent-based) compaction settings to a {@link CompactionConfig}. */
export function automaticCompactionConfig(settings: AgenticChatSettings): CompactionConfig {
  const thresholdFraction = Math.min(0.95, Math.max(0.5, DEFAULT_COMPACTION_THRESHOLD_PERCENT / 100));
  return {
    enabled: settings.compaction?.enabled ?? DEFAULT_COMPACTION_CONFIG.enabled,
    thresholdFraction,
    keepFraction: DEFAULT_COMPACTION_CONFIG.keepFraction,
  };
}
