import { collectDroppedUsage } from "./session-usage";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { addUsage, emptyUsage } from "./usage";
import type { AgenticChatSettings } from "../settings-schema";
import {
  activeModelConfig,
  apiKeyForProvider,
  DEFAULT_COMPACTION_THRESHOLD_PERCENT,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from "../settings-schema";
import { resolveTurnModel } from "../llm/models";
import type { SessionBinding } from "./session-actions";
import {
  DEFAULT_COMPACTION_CONFIG,
  buildSummaryMessage,
  checkCompactionDue,
  collectCompactedChildRuns,
  collectCompactionManifest,
  estimateContextUsage,
  isSummaryMessage,
  planCompaction,
  type CompactionConfig,
} from "./compaction";
import { errorMessage } from "../utils/errors";
import { generateSummaryWithStream, type SummaryResult } from "./compaction-summary";

const HTTP_REFERER = "https://github.com/tardigrde/obsidian-agentic-chat";
const X_TITLE = "Obsidian Agentic Chat";

/** Tokens reserved for the summarization prompt + its output during compaction. */
const COMPACTION_RESERVE_TOKENS = 16_384;

/** Summary calls need more time than ordinary turn streaming on large sessions. */
const MIN_COMPACTION_TIMEOUT_MS = 60_000;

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
}

/** Where a compaction pass lands its result: the session queue in production. */
export interface CompactionTarget {
  /** The session and generation the caller's messages were read from. */
  getBinding(): SessionBinding;
  /**
   * Append the summary record and put `[summary, ...keep]` on the live agent.
   * `firstKeptIndex` is the index in the supplied transcript of the first
   * message entry retained verbatim; nothing before it is rewritten.
   */
  commitCompaction(messages: AgentMessage[], firstKeptIndex: number, binding: SessionBinding): Promise<void>;
}

export type AgentCompactionSkipReason =
  | "missing_api_key"
  | "spend_cap"
  | "no_plan"
  | "busy"
  | "summary_empty"
  | "summary_failed"
  | "already_summarized"
  | "no_gain";

export type AgentCompactionRunResult =
  | { status: "compacted"; messages: AgentMessage[] }
  | { status: "skipped"; reason: AgentCompactionSkipReason; message: string };

export interface AgentCompactionRuntimeOptions {
  getSettings: () => AgenticChatSettings;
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
  private readonly session: CompactionTarget;
  private readonly buildStreamFn: () => StreamFn;
  private readonly injectedSummarize?: SummarizeFn;
  private readonly recordUsage: (usage: Usage) => void;
  private readonly spendCapReason: (inFlightCostUsd?: number) => string | undefined;
  /** Single-flight: equivalent callers share one run; forced/manual callers never do. */
  private inFlight: Promise<AgentCompactionRunResult> | null = null;
  /** Controller for the in-flight pass; dispose aborts it so a closed tab cannot commit late. */
  private abortController: AbortController | null = null;
  /** Set once: a closed tab must not start a pass that began after dispose's first await. */
  private aborted = false;

  constructor(options: AgentCompactionRuntimeOptions) {
    this.getSettings = options.getSettings;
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
    // An automatic caller joins the running pass: both want the same automatic
    // summary. A manual `/compact` must not join: its instructions and force
    // flag belong to a different request, and the joined pass would silently
    // ignore them. Returning busy is honest; the user can retry when it ends.
    if (this.inFlight) {
      if (options.force || options.customInstructions?.trim()) {
        return {
          status: "skipped",
          reason: "busy",
          message: "A compaction is already running. Wait for it to finish, then run /compact again.",
        };
      }
      return this.inFlight;
    }
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener("abort", forwardAbort, { once: true });
    this.abortController = controller;
    const run = this.performCompaction(messages, contextWindow, { ...options, signal: controller.signal });
    this.inFlight = run;
    try {
      return await run;
    } finally {
      options.signal?.removeEventListener("abort", forwardAbort);
      if (this.abortController === controller) this.abortController = null;
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  /** Abort the active pass and keep this runtime closed: later starts and commits are skipped. */
  abort(): void {
    this.aborted = true;
    this.abortController?.abort();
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
      return { status: "skipped", reason: "summary_failed", message: "Nothing compacted. Summarization aborted." };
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
    const summary = await this.summarizeForCompaction(plan.summarize, contextWindow, options.customInstructions, options.signal);
    if (options.signal?.aborted) {
      return { status: "skipped", reason: "summary_failed", message: "Nothing compacted. Summarization aborted." };
    }
    if (!summary.ok) return { status: "skipped", reason: summary.reason, message: summary.message };
    if (!summary.summary.trim()) {
      return {
        status: "skipped",
        reason: "summary_empty",
        message: "Nothing compacted. The summary request returned no text, so the transcript was left unchanged.",
      };
    }
    // Carry the dropped turns' usage onto the summary message so the session
    // total is preserved on reload/rewind. Include usage already carried by an
    // earlier summary in this slice, so iterative compaction never loses it.
    const dropped = collectDroppedUsage(plan.summarize);
    // The summary calls are billed too: count them in this session's total (#627).
    if (summary.usage) addUsage(dropped, summary.usage);
    const manifest = collectCompactionManifest(plan.summarize);
    const newMessages = [buildSummaryMessage(summary.summary, Date.now(), dropped, manifest, collectCompactedChildRuns(plan.summarize)), ...plan.keep];
    const beforeTokens = estimateContextUsage(messages);
    const afterTokens = estimateContextUsage(newMessages);
    // A summary that is as large as what it replaces would not free context;
    // leave the transcript untouched instead of reporting an unchanged load.
    if (afterTokens >= beforeTokens) {
      return {
        status: "skipped",
        reason: "no_gain",
        message:
          `Nothing compacted. The summary is not smaller than the conversation it would replace ` +
          `(${beforeTokens} → ${afterTokens} estimated tokens), so the transcript was left unchanged.`,
      };
    }
    // The captured binding stops a swap, rewind, or rewrite during
    // summarization from landing this transcript on a different one. The session
    // appends a compaction record and never rewrites the old messages.
    await this.session.commitCompaction(newMessages, messages.length - plan.keep.length, binding);
    return { status: "compacted", messages: newMessages };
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
  ): Promise<SummaryResult> {
    const chunks = chunkMessagesForSummary(messages, summaryInputBudget(contextWindow));
    let previousSummary: string | undefined;
    let usage: Usage | undefined;

    for (const chunk of chunks) {
      if (signal?.aborted) {
        return { ok: false, reason: "summary_failed", message: "Nothing compacted. Summarization aborted.", usage };
      }
      const capReason = this.spendCapReason(usage?.cost.total ?? 0);
      if (capReason) return { ok: false, reason: "spend_cap", message: `Nothing compacted. ${capReason}`, usage };
      const result = this.injectedSummarize
        ? await this.summarizeInjectedChunk(chunk, customInstructions, previousSummary, signal)
        : await this.summarizeModelChunk(chunk, customInstructions, previousSummary, signal);
      if (result.usage) addUsage((usage ??= emptyUsage()), result.usage);
      if (!result.ok) return { ...result, usage };
      previousSummary = result.summary;
    }

    return { ok: true, summary: previousSummary ?? "", usage };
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
  ): Promise<SummaryResult> {
    const settings = this.getSettings();
    const { controller, dispose } = linkedAbortController(signal);
    try {
      const apiKey = apiKeyForProvider(settings, settings.provider);
      if (!apiKey) {
        return {
          ok: false,
          reason: "missing_api_key",
          message: `Nothing compacted. No API key is available for ${settings.provider}.`,
        };
      }
      const turn = resolveTurnModel(activeModelConfig(settings), settings.thinkingLevel);
      const result = await generateSummaryWithStream(
        messages,
        turn.model,
        this.buildStreamFn(),
        COMPACTION_RESERVE_TOKENS,
        apiKey,
        { "HTTP-Referer": HTTP_REFERER, "X-Title": X_TITLE },
        controller.signal,
        customInstructions,
        previousSummary,
        turn.level,
      );
      if (result.usage) this.recordUsage(result.usage);
      return result;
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
}

/** One abort controller linked to both the compaction timeout and the caller's Stop signal. */
function linkedAbortController(signal?: AbortSignal): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), compactionTimeoutMs());
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    dispose: () => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function compactionNoPlanMessage(
  messages: AgentMessage[],
  contextWindow: number,
  config: CompactionConfig,
  overheadTokens = 0,
): string {
  if (!config.enabled) return "Nothing compacted. Auto-compaction is disabled in settings.";
  if (contextWindow <= 0) return "Nothing compacted. The active model has no known context window.";
  const userTurns = messages.filter((message) => message.role === "user").length;
  if (userTurns < 2) return `Nothing compacted. Need at least two user turns; this conversation has ${userTurns}.`;
  // Same total as the context bar: transcript plus system prompt, tool schemas,
  // and response reserve.
  const due = checkCompactionDue(messages, contextWindow, config, overheadTokens);
  const threshold = Math.round(due.thresholdTokens);
  if (due.reason === "below_threshold") {
    return `Nothing compacted. The context load is below the compaction threshold (${due.loadTokens}/${threshold} estimated tokens).`;
  }
  if (due.reason === "overhead_bound") {
    return (
      `Nothing compacted. The context load is above the compaction threshold (${due.loadTokens}/${threshold} estimated tokens), ` +
      `but the transcript (${due.transcriptTokens} tokens) already fits the keep budget. The rest is system prompt, ` +
      "tool schemas, and response reserve, which compaction cannot shrink."
    );
  }
  return "Nothing compacted. No safe user-turn boundary was found.";
}

function summaryInputBudget(contextWindow: number): number {
  return Math.max(4_000, contextWindow - COMPACTION_RESERVE_TOKENS - 8_000);
}

function compactionTimeoutMs(): number {
  return Math.max(MIN_COMPACTION_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS);
}

function chunkMessagesForSummary(messages: AgentMessage[], maxTokens: number): AgentMessage[][] {
  if (messages.length === 0) return [];
  const chunks: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  let currentTokens = 0;

  for (const message of messages) {
    const tokens = estimateContextUsage([message]);
    if (current.length > 0 && currentTokens + tokens > maxTokens) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(message);
    currentTokens += tokens;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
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
