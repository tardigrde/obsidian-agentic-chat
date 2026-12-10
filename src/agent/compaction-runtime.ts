import { sumSubagentResultUsage } from "./session-usage";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { contentText, normalizeContext, type Usage } from "@earendil-works/pi-ai";
import type { AgenticChatSettings } from "../settings-schema";
import {
  activeModelConfig,
  apiKeyForProvider,
  DEFAULT_COMPACTION_THRESHOLD_PERCENT,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from "../settings-schema";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { resolveTurnModel, type AgentModel } from "../llm/models";
import { AgentStreamRuntime } from "./stream-runtime";
import type { SessionBinding } from "./session-actions";
import { addUsage, emptyUsage, sumAssistantUsage } from "./usage";
import {
  DEFAULT_COMPACTION_CONFIG,
  buildSummaryMessage,
  checkCompactionDue,
  collectCompactionManifest,
  estimateContextUsage,
  getCompactedUsage,
  isSummaryMessage,
  planCompaction,
  type CompactionConfig,
} from "./compaction";
import { isStopNoticeMessage } from "./stop-notice";
import { errorMessage } from "../utils/errors";
import { textContent } from "../tools/result";

const HTTP_REFERER = "https://github.com/tardigrde/obsidian-agentic-chat";
const X_TITLE = "Obsidian Agentic Chat";

/** Tokens reserved for the summarization prompt + its output during compaction. */
const COMPACTION_RESERVE_TOKENS = 16_384;

/** Summary calls need more time than ordinary turn streaming on large sessions. */
const MIN_COMPACTION_TIMEOUT_MS = 60_000;

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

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
  | "no_plan"
  | "busy"
  | "summary_empty"
  | "summary_failed"
  | "already_summarized"
  | "no_gain";

export type AgentCompactionRunResult =
  | { status: "compacted"; messages: AgentMessage[] }
  | { status: "skipped"; reason: AgentCompactionSkipReason; message: string };

type SummaryResult =
  | { ok: true; summary: string }
  | {
      ok: false;
      reason: Exclude<AgentCompactionSkipReason, "no_plan" | "busy" | "already_summarized" | "no_gain">;
      message: string;
    };

export interface AgentCompactionRuntimeOptions {
  getSettings: () => AgenticChatSettings;
  session: CompactionTarget;
  buildStreamFn?: () => StreamFn;
  summarize?: SummarizeFn;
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
  /** Single-flight: equivalent callers share one run; forced/manual callers never do. */
  private inFlight: Promise<AgentCompactionRunResult> | null = null;

  constructor(options: AgentCompactionRuntimeOptions) {
    this.getSettings = options.getSettings;
    this.session = options.session;
    // The fallback goes through the same runtime as a turn (retries, proxy,
    // rejected fields), never a bare provider call (#587 correctness review).
    const fallback = new AgentStreamRuntime({ getSettings: options.getSettings });
    this.buildStreamFn = options.buildStreamFn ?? (() => fallback.buildStreamFn());
    this.injectedSummarize = options.summarize;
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
    const run = this.performCompaction(messages, contextWindow, options);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async performCompaction(
    messages: AgentMessage[],
    contextWindow: number,
    options: AgentCompactionRuntimeOptionsForRun,
  ): Promise<AgentCompactionRunResult> {
    // Summarization can take seconds and the user can switch sessions meanwhile.
    // Callers that captured a session with their messages pass it in so a swap
    // during their own pre-work cannot retarget this rewrite.
    const binding = options.binding ?? this.session.getBinding();
    const config = options.force
      ? // A manual pass folds the whole transcript except the latest turn. The
        // automatic keep budget would otherwise cut at the first user boundary
        // that fits, leaving most turns unsummarized at low load.
        { ...compactionConfig(this.getSettings()), enabled: true, thresholdFraction: 0, keepFraction: 0 }
      : compactionConfig(this.getSettings());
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
    const summary = await this.summarizeForCompaction(plan.summarize, contextWindow, options.customInstructions);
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
    const manifest = collectCompactionManifest(plan.summarize);
    const newMessages = [buildSummaryMessage(summary.summary, Date.now(), dropped, manifest), ...plan.keep];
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
   * summarizes through the same stream function as chat. The summary call's own
   * small token cost is not captured by the provider stream result, so it is left
   * out of the session total.
   */
  private async summarizeForCompaction(
    messages: AgentMessage[],
    contextWindow: number,
    customInstructions?: string,
  ): Promise<SummaryResult> {
    const chunks = chunkMessagesForSummary(messages, summaryInputBudget(contextWindow));
    let previousSummary: string | undefined;

    for (const chunk of chunks) {
      const result = this.injectedSummarize
        ? await this.summarizeInjectedChunk(chunk, customInstructions, previousSummary)
        : await this.summarizeModelChunk(chunk, customInstructions, previousSummary);
      if (!result.ok) return result;
      previousSummary = result.summary;
    }

    return { ok: true, summary: previousSummary ?? "" };
  }

  private async summarizeInjectedChunk(
    messages: AgentMessage[],
    customInstructions: string | undefined,
    previousSummary: string | undefined,
  ): Promise<SummaryResult> {
    // Bound the summary call so a hung request can't stall the user's prompt.
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), compactionTimeoutMs());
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
      window.clearTimeout(timer);
    }
  }

  private async summarizeModelChunk(
    messages: AgentMessage[],
    customInstructions: string | undefined,
    previousSummary: string | undefined,
  ): Promise<SummaryResult> {
    const settings = this.getSettings();
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), compactionTimeoutMs());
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
      return await generateSummaryWithStream(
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
    } catch (error) {
      return {
        ok: false,
        reason: "summary_failed",
        message: `Nothing compacted. Summary request failed: ${errorMessage(error)}`,
      };
    } finally {
      window.clearTimeout(timer);
    }
  }
}

/** Higher truncation threshold for tool results during compaction serialization.
 * The upstream default is 2K chars; we raise it to 8K so the summarizer sees
 * enough of large read outputs to retain useful context. */
const COMPACTION_TOOL_RESULT_MAX_CHARS = 8_000;

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncatedChars = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

/** Serialize LLM messages to plain text for summarization prompts.
 * Copied from pi-agent-core with a higher tool-result truncation budget. */
function serializeConversation(messages: readonly AgentMessage[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    // Guard stop notices are transcript-only (#283); a summary must not
    // carry them back into the model context.
    if (isStopNoticeMessage(msg)) continue;
    const part = serializeMessage(msg);
    if (part) parts.push(part);
  }
  return parts.join("\n\n");
}

function serializeMessage(msg: AgentMessage): string | undefined {
  switch (msg.role) {
    case "user":
      return serializeUserMessage((msg as unknown as { content: Parameters<typeof contentText>[0] }).content);
    case "assistant":
      return serializeAssistantMessage((msg as unknown as { content: Parameters<typeof contentText>[0] }).content);
    case "toolResult":
      return serializeToolResultMessage((msg as unknown as { content: Parameters<typeof contentText>[0] }).content);
    default:
      return undefined;
  }
}

function serializeUserMessage(content: Parameters<typeof contentText>[0]): string | undefined {
  const text = contentText(content, "");
  return text ? `[User]: ${text}` : undefined;
}

function serializeAssistantMessage(content: Parameters<typeof contentText>[0]): string | undefined {
  const parts: string[] = [];
  const thinking = serializeAssistantThinking(content);
  if (thinking) parts.push(thinking);
  const hasText = Array.isArray(content) && content.some((b) => (b as { type?: string }).type === "text");
  if (hasText) parts.push(`[Assistant]: ${contentText(content)}`);
  const toolCalls = serializeAssistantToolCalls(content);
  if (toolCalls) parts.push(toolCalls);
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function serializeAssistantThinking(content: Parameters<typeof contentText>[0]): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const thinkingParts: string[] = [];
  for (const block of content) {
    if ((block as { type?: string }).type === "thinking") {
      thinkingParts.push((block as { thinking: string }).thinking);
    }
  }
  return thinkingParts.length > 0 ? `[Assistant thinking]: ${thinkingParts.join("\n")}` : undefined;
}

function serializeAssistantToolCalls(content: Parameters<typeof contentText>[0]): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const toolCalls: string[] = [];
  for (const block of content) {
    if ((block as { type?: string }).type === "toolCall") {
      const tc = block as { name: string; arguments: Record<string, unknown> };
      const argsStr = Object.entries(tc.arguments)
        .map(([k, v]) => `${k}=${safeJsonStringify(v)}`)
        .join(", ");
      toolCalls.push(`${tc.name}(${argsStr})`);
    }
  }
  return toolCalls.length > 0 ? `[Assistant tool calls]: ${toolCalls.join("; ")}` : undefined;
}

function serializeToolResultMessage(content: Parameters<typeof contentText>[0]): string | undefined {
  const text = contentText(content, "");
  if (!text) return undefined;
  return `[Tool result]: ${truncateForSummary(text, COMPACTION_TOOL_RESULT_MAX_CHARS)}`;
}

async function generateSummaryWithStream(
  currentMessages: AgentMessage[],
  model: AgentModel,
  streamFn: StreamFn,
  reserveTokens: number,
  apiKey: string,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  customInstructions?: string,
  previousSummary?: string,
  thinkingLevel?: ThinkingLevel,
): Promise<SummaryResult> {
  const maxTokens = Math.min(
    Math.floor(0.8 * reserveTokens),
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
  let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
  if (customInstructions) {
    basePrompt = `${basePrompt}\n\nAdditional instructions: ${customInstructions}`;
  }
  // Summarization only wants the dialogue: the transcript also carries pi's
  // system message, which holds the full system prompt and every tool schema
  // and would duplicate the `SUMMARIZATION_SYSTEM_PROMPT` sent alongside it.
  const conversationText = serializeConversation(currentMessages);
  let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary) {
    promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  }
  promptText += basePrompt;

  const summarizationMessages = [
    {
      role: "user" as const,
      content: [textContent(promptText)],
      timestamp: Date.now(),
    },
  ];

  const responseStream = await streamFn(
    model,
    // `StreamFn` takes a `TranscriptContext`, which carries the prompt as a
    // leading system message rather than a `systemPrompt` field.
    normalizeContext({ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, messages: summarizationMessages }),
    model.reasoning && thinkingLevel && thinkingLevel !== "off"
      ? { maxTokens, signal, apiKey, headers, reasoning: thinkingLevel }
      : { maxTokens, signal, apiKey, headers },
  );
  const response = await responseStream.result();
  if (response.stopReason === "aborted") {
    return {
      ok: false,
      reason: "summary_failed",
      message: `Nothing compacted. ${response.errorMessage || "Summarization aborted"}.`,
    };
  }
  if (response.stopReason === "error") {
    return {
      ok: false,
      reason: "summary_failed",
      message: `Nothing compacted. Summarization failed: ${response.errorMessage || "Unknown error"}.`,
    };
  }

  return {
    ok: true,
    summary: response.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n"),
  };
}

/**
 * Total usage to carry onto a new summary: the assistant turns being dropped plus
 * any usage an earlier summary in the same slice already carried (iterative
 * compaction), so nothing is lost when the old summary is folded into the new one.
 */
function collectDroppedUsage(messages: AgentMessage[]): Usage {
  const total = emptyUsage();
  const assistant = sumAssistantUsage(messages);
  if (assistant) addUsage(total, assistant);
  // Subagent dispatches folded into the summary keep their cost too (U4 #8).
  addUsage(total, sumSubagentResultUsage(messages).usage);
  for (const message of messages) {
    const carried = getCompactedUsage(message);
    if (carried) addUsage(total, carried);
  }
  return total;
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
function compactionConfig(settings: AgenticChatSettings): CompactionConfig {
  const thresholdFraction = Math.min(0.95, Math.max(0.5, DEFAULT_COMPACTION_THRESHOLD_PERCENT / 100));
  return {
    enabled: settings.compaction?.enabled ?? DEFAULT_COMPACTION_CONFIG.enabled,
    thresholdFraction,
    keepFraction: DEFAULT_COMPACTION_CONFIG.keepFraction,
  };
}
