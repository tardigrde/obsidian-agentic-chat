import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_NETWORK_RETRIES,
  DEFAULT_MAX_TOKENS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_TEMPERATURE,
  NO_API_KEY_PLACEHOLDER,
  type AgenticChatSettings,
} from "../settings-schema";
import { apiKeyForModel } from "../profile-settings";
import { createModelFetch } from "../llm/openai-compatible-request";
import { createObsidianFetcher } from "../tools/web-fetch";
import { markRejectedField, rejectedFields, RESPONSES_REASONING_TOKEN } from "../llm/capability-store";
import { sharedAgentModels } from "../llm/providers";
import { createProxiedFetcher } from "../mcp/fetcher";
import {
  backoffDelayMs,
  classifyError,
  getRetryAfterMsFromHeaders,
  shouldRetryError,
  sleepWithAbort,
  type ClassifiedError,
} from "./error-classifier";
import { retryReason, shortenEventError, shortProviderError } from "./provider-error-text";
import { classifyStreamTimeout, createAttemptTimer, hasUsableContent, StreamTimeoutError, timeoutAbortAsTransient } from "./stream-attempt";

const HTTP_REFERER = "https://github.com/tardigrde/obsidian-agentic-chat";
const X_TITLE = "Obsidian Agentic Chat";
const NO_PROFILE_KEY_MESSAGE =
  "Nothing was sent: the model profile of this request was deleted, changed to another server, or has no API key. Check Settings → Models, or pick a profile with /model.";

const CONTENT_EVENT_TYPES = new Set([
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);

interface StreamAttemptResult {
  kind: "result";
  buffered: unknown[];
  hadContent: boolean;
  result: AssistantMessage;
  errorMessage?: string;
  retryAfterMs?: number;
}

interface StreamAttemptFailure {
  kind: "threw";
  buffered: unknown[];
  hadContent: boolean;
  classified: ClassifiedError;
  errorMessage: string;
  retryAfterMs?: number;
}

type StreamAttemptOutcome = StreamAttemptResult | StreamAttemptFailure;

interface RetryPlan {
  classified: ClassifiedError;
  delay: number;
  /** A rejected-field retry: dropping a refused field is not a network retry, so it spends no attempt budget. */
  free?: boolean;
}

/**
 * Optional request fields a provider may refuse, per API format: a 400 naming
 * the match word retries without the payload keys it drops. The stored token
 * is the match word; `withoutRejectedFields` deletes the real payload keys.
 */
const DROPPABLE_BY_API: Readonly<Record<string, ReadonlyArray<{ match: string; drop: readonly string[] }>>> = {
  "openai-completions": [
    { match: "reasoning_effort", drop: ["reasoning_effort"] },
    { match: "stream_options", drop: ["stream_options"] },
  ],
  // A Responses 400 may name the payload field (`reasoning`) or the effort word
  // (`reasoning_effort 'none' is not supported`, measured on Meta #587): both
  // contain "reasoning". Dropping `reasoning` also drops `include`, which only
  // asks for encrypted reasoning content the turn then does not need. A gateway
  // that refuses `include` itself names only that field, so it comes first.
  "openai-responses": [
    { match: "include", drop: ["include"] },
    { match: RESPONSES_REASONING_TOKEN, drop: ["reasoning", "include"] },
  ],
};

function droppableFor(api: string): ReadonlyArray<{ match: string; drop: readonly string[] }> {
  return DROPPABLE_BY_API[api] ?? DROPPABLE_BY_API["openai-completions"];
}

/** The payload keys dropping one token removes, on this API. */
export function payloadKeysDroppedBy(token: string, api: string): readonly string[] {
  return droppableFor(api).find((entry) => entry.match === token)?.drop ?? [token];
}

/**
 * The droppable token a 400 names for this API, when it is not dropped already.
 * Matching is case-insensitive over the message and its untruncated detail.
 * When the sent payload's keys are known, a token counts only if dropping it
 * would remove a key that was actually sent — a 400 that merely mentions
 * reasoning (about replayed history, on a Default turn that sent none) must
 * not drop the field for the rest of the session.
 */
export function rejectedFieldIn(
  classified: ClassifiedError,
  alreadyDropped: ReadonlySet<string>,
  api: string,
  payloadKeys?: ReadonlySet<string>,
): string | undefined {
  const status =
    classified.status ??
    Number(/^\s*([45]\d{2})\b/.exec(classified.message)?.[1] ?? /API error\s*\(\s*([45]\d{2})\s*\)\s*:/i.exec(classified.message)?.[1]);
  if (status !== 400) return undefined;
  const haystack = `${classified.message}\n${classified.detail ?? ""}`.toLowerCase();
  return droppableFor(api).find(
    (entry) =>
      haystack.includes(entry.match.toLowerCase()) &&
      !alreadyDropped.has(entry.match) &&
      (!payloadKeys || entry.drop.some((key) => payloadKeys.has(key))),
  )?.match;
}

/** Leave out the payload fields this model refused before, on this API. */
export function withoutRejectedFields(payload: unknown, fields: ReadonlySet<string>, api: string): unknown {
  if (fields.size === 0 || typeof payload !== "object" || payload === null) return payload;
  const next = { ...(payload as Record<string, unknown>) };
  for (const token of fields) {
    const entry = droppableFor(api).find((candidate) => candidate.match === token);
    for (const key of entry ? entry.drop : [token]) delete next[key];
  }
  return next;
}


function eventType(event: unknown): string | undefined {
  return (event as { type?: string }).type;
}

function isContentEvent(event: unknown): boolean {
  const type = eventType(event);
  return type !== undefined && CONTENT_EVENT_TYPES.has(type);
}

function eventErrorMessage(event: unknown): string | undefined {
  if (eventType(event) !== "error") return undefined;
  const err =
    (event as { error?: { errorMessage?: string } }).error?.errorMessage ??
    (event as { error?: string }).error ??
    "stream error";
  return typeof err === "string" ? err : String(err);
}

function resultErrorMessage(result: AssistantMessage, previous: string | undefined): string | undefined {
  if (result.stopReason === "error" && result.errorMessage) return result.errorMessage;
  if (result.stopReason === "aborted") return result.errorMessage ?? "aborted";
  return previous;
}

/** Stream-only guard on top of the shared retry decision: never replay after content. */
export function shouldRetryStreamError(
  classified: ClassifiedError,
  hadContent: boolean,
  attempt: number,
  maxRetries: number,
  signal?: AbortSignal,
): boolean {
  return !hadContent && !signal?.aborted && shouldRetryError(classified, attempt, maxRetries);
}

export type StreamSimpleFn = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export interface AgentStreamRuntimeOptions {
  getSettings: () => AgenticChatSettings;
  streamFn?: StreamFn;
  streamSimpleFn?: StreamSimpleFn;
  /** Called once when a gateway first refuses a request field for a model (the thinking-off notice). */
  onRejectedField?: (model: Model<Api>, token: string) => void;
  /** A retry is about to wait ("Server error (503), retry 1 of 2"), or undefined once it is over. */
  onRetryStatus?: (notice: string | undefined) => void;
}

/** Set by `scripts/build.mjs`: true only in the e2e build, never in a release. */
declare const __AGENTIC_CHAT_ENABLE_E2E_STREAM__: boolean | undefined;

/**
 * The eval harness pins sampling so a score compares like with like. The e2e
 * spec sets the global; a release build drops the read with the flag.
 */
function evalTemperatureOverride(): unknown {
  if (typeof __AGENTIC_CHAT_ENABLE_E2E_STREAM__ === "undefined" || !__AGENTIC_CHAT_ENABLE_E2E_STREAM__) return undefined;
  return (window as { __AGENTIC_CHAT_EVAL_TEMPERATURE__?: unknown }).__AGENTIC_CHAT_EVAL_TEMPERATURE__;
}

/** A finite override wins; anything else keeps the product default. */
function resolveTemperature(base: number, override: unknown): number {
  return typeof override === "number" && Number.isFinite(override) ? override : base;
}

/**
 * Builds the model stream function used by parent and child agents. This owns
 * request option shaping, the proxy, and retries; callers own
 * when to create or refresh the pi Agent.
 */
export class AgentStreamRuntime {
  private readonly getSettings: () => AgenticChatSettings;
  private readonly injectedStreamFn?: StreamFn;
  private readonly streamSimpleFn: StreamSimpleFn;
  private readonly onRejectedField?: (model: Model<Api>, token: string) => void;
  private readonly onRetryStatus?: (notice: string | undefined) => void;

  constructor(options: AgentStreamRuntimeOptions) {
    this.getSettings = options.getSettings;
    this.injectedStreamFn = options.streamFn;
    this.onRejectedField = options.onRejectedField;
    this.onRetryStatus = options.onRetryStatus;
    this.streamSimpleFn =
      options.streamSimpleFn ?? ((model, context, streamOptions) => sharedAgentModels().streamSimple(model, context, streamOptions));
  }

  /** `reportRetries`: the chat's own turn. Subagents and compaction run beside it and stay quiet. */
  buildStreamFn({ reportRetries = false } = {}): StreamFn {
    if (this.injectedStreamFn) return this.injectedStreamFn;
    const report = reportRetries ? this.onRetryStatus : undefined;
    return (model, context, options) => {
      const settings = this.getSettings();
      // Parent, subagents, and compaction all send through here: the key comes
      // from the profile the model was built from (#673).
      const apiKey = options?.apiKey ?? apiKeyForModel(settings, model);
      if (!apiKey) {
        const refused = createAssistantMessageEventStream();
        this.pushStreamError(refused, model, "error", NO_PROFILE_KEY_MESSAGE);
        return refused;
      }
      const streamOptions: SimpleStreamOptions = {
        ...options,
        apiKey,
        temperature: resolveTemperature(DEFAULT_TEMPERATURE, evalTemperatureOverride()),
        ...(DEFAULT_MAX_TOKENS > 0 ? { maxTokens: DEFAULT_MAX_TOKENS } : {}),
        timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        maxRetries: DEFAULT_MAX_NETWORK_RETRIES,
        headers: {
          "HTTP-Referer": HTTP_REFERER,
          "X-Title": X_TITLE,
          ...(options?.headers),
          ...(apiKey === NO_API_KEY_PLACEHOLDER ? { authorization: null } : {}),
        },
      };
      const onPayload = options?.onPayload;
      // The keys of the last payload actually sent, so a rejected-field retry
      // only fires for a field that was in it (see rejectedFieldIn).
      const seenPayload: { keys?: ReadonlySet<string> } = {};
      streamOptions.onPayload = async (payload, payloadModel) => {
        const next = (await onPayload?.(payload, payloadModel)) ?? payload;
        if (typeof next === "object" && next !== null) seenPayload.keys = new Set(Object.keys(next));
        return withoutRejectedFields(next, rejectedFields(model.provider, model.baseUrl, model.id, model.api), model.api);
      };
      // A configured proxy carries every remote model request (OpenRouter,
      // self-hosted gateways, and a remote Ollama URL); noProxy keeps a local
      // Ollama server direct. The fetch speaks the model's own API format (#587):
      // a Responses model keeps `stream: true` and reads a lone JSON response
      // through the Responses converter.
      if (settings.network.proxyUrl) {
        streamOptions.fetch = createModelFetch(
          createProxiedFetcher(settings.network, createObsidianFetcher(DEFAULT_REQUEST_TIMEOUT_MS)),
          model.api === "openai-responses" ? "openai-responses" : "openai-completions",
        );
      }
      return this.wrapStreamSimpleWithRetry(model, context, streamOptions, options?.signal, seenPayload, report);
    };
  }

  private wrapStreamSimpleWithRetry(
    model: Model<Api>,
    context: TranscriptContext,
    streamOptions: SimpleStreamOptions,
    signal?: AbortSignal,
    seenPayload: { keys?: ReadonlySet<string> } = {},
    report?: AgentStreamRuntimeOptions["onRetryStatus"],
  ): AssistantMessageEventStream {
    const maxRetries = Math.max(0, Math.floor(streamOptions.maxRetries ?? 0));
    if (maxRetries === 0) return this.streamSimpleFn(model, context, streamOptions);
    const outer = createAssistantMessageEventStream();
    void this.runStreamWithRetries(model, context, streamOptions, signal, maxRetries, outer, seenPayload, report);
    return outer;
  }

  private async runStreamWithRetries(
    model: Model<Api>,
    context: TranscriptContext,
    streamOptions: SimpleStreamOptions,
    signal: AbortSignal | undefined,
    maxRetries: number,
    outer: AssistantMessageEventStream,
    seenPayload: { keys?: ReadonlySet<string> },
    report: AgentStreamRuntimeOptions["onRetryStatus"],
  ): Promise<void> {
    // A stop that came before the request (the spend cap stops a turn between model calls) sends nothing.
    if (signal?.aborted) {
      this.pushStreamError(outer, model, "aborted", "aborted");
      return;
    }
    let attempt = 0;
    for (;;) {
      // What was known when this attempt left: a parallel turn may learn the refused field while it flies.
      const known = new Set(rejectedFields(model.provider, model.baseUrl, model.id, model.api));
      const outcome = await this.attemptStream(model, context, streamOptions, signal, outer, report);
      const plan = this.planRetry(model, outcome, attempt, maxRetries, streamOptions, known, signal, seenPayload.keys);
      if (!plan) {
        if (attempt > 0 && !outcome.hadContent) report?.(undefined);
        this.finishAttempt(outer, outcome, model, signal);
        return;
      }
      if (!plan.free) report?.(`${retryReason(plan.classified)}, retry ${attempt + 1} of ${maxRetries}`);
      if (!(await this.delayBeforeRetry(outcome, plan, attempt, maxRetries, outer, model, signal))) {
        report?.(undefined);
        return;
      }
      if (!plan.free) attempt += 1;
    }
  }

  private async attemptStream(
    model: Model<Api>,
    context: TranscriptContext,
    streamOptions: SimpleStreamOptions,
    signal: AbortSignal | undefined,
    outer: AssistantMessageEventStream,
    report: AgentStreamRuntimeOptions["onRetryStatus"],
  ): Promise<StreamAttemptOutcome> {
    // Held back only until the first content: before it an attempt can still be
    // retried, after it never (`shouldRetryStreamError`), so the UI gets it live.
    const buffered: unknown[] = [];
    let hadContent = false;
    let errorMessage: string | undefined;
    // The provider library turns an HTTP error into a string, so headers reach
    // the caller only through onResponse; capture Retry-After there (SC-2).
    let retryAfterMs: number | undefined;
    const callerOnResponse = streamOptions.onResponse;
    const timeoutMs = typeof streamOptions.timeoutMs === "number" && streamOptions.timeoutMs > 0 ? streamOptions.timeoutMs : undefined;
    const attemptTimer = createAttemptTimer(timeoutMs, signal);
    try {
      const innerOptions: SimpleStreamOptions = {
        ...streamOptions,
        maxRetries: 0,
        signal: attemptTimer.signal,
        onResponse: async (response, responseModel) => {
          if (response.status >= 400) retryAfterMs = getRetryAfterMsFromHeaders(response.headers) ?? retryAfterMs;
          await callerOnResponse?.(response, responseModel);
        },
      };
      const inner = this.streamSimpleFn(model, context, innerOptions);
      const iterator = inner[Symbol.asyncIterator]();
      while (true) {
        const step = await attemptTimer.bounded(iterator.next());
        if (step.done) break;
        const event = step.value;
        buffered.push(event);
        if (isContentEvent(event) && !hadContent) {
          hadContent = true;
          report?.(undefined);
        }
        const eventError = eventErrorMessage(event);
        // Nothing classifies an attempt that showed content, so its error is cut on the way out.
        if (hadContent) for (const held of buffered.splice(0)) outer.push(shortenEventError(held) as never);
        if (eventError !== undefined) errorMessage = eventError;
      }
      const result = await attemptTimer.bounded(inner.result());
      if (result.stopReason === "stop" && !hasUsableContent(result)) {
        result.stopReason = "error";
        result.errorMessage = "The model returned an empty response.";
      }
      return { kind: "result", buffered, hadContent, result, errorMessage: resultErrorMessage(result, errorMessage), retryAfterMs };
    } catch (error) {
      if (error instanceof StreamTimeoutError) {
        const classified = classifyStreamTimeout(error, buffered.length > 0);
        return { kind: "threw", buffered, hadContent, classified, errorMessage: error.message, retryAfterMs };
      }
      const classified = timeoutAbortAsTransient(classifyError(error), signal);
      return { kind: "threw", buffered, hadContent, classified, errorMessage: shortProviderError(classified.message), retryAfterMs };
    } finally {
      attemptTimer.clear();
    }
  }

  private classifyOutcome(outcome: StreamAttemptOutcome, signal?: AbortSignal): ClassifiedError | undefined {
    const classified =
      outcome.kind === "threw"
        ? timeoutAbortAsTransient(outcome.classified, signal)
        : outcome.errorMessage
          ? timeoutAbortAsTransient(classifyError(outcome.errorMessage), signal)
          : undefined;
    if (!classified) return undefined;
    if (classified.retryAfterMs === undefined && outcome.retryAfterMs !== undefined) return { ...classified, retryAfterMs: outcome.retryAfterMs };
    return classified;
  }

  private planRetry(
    model: Model<Api>,
    outcome: StreamAttemptOutcome,
    attempt: number,
    maxRetries: number,
    streamOptions: SimpleStreamOptions,
    known: ReadonlySet<string>,
    signal?: AbortSignal,
    payloadKeys?: ReadonlySet<string>,
  ): RetryPlan | undefined {
    const classified = this.classifyOutcome(outcome, signal);
    if (!classified) return undefined;
    // A billed failed attempt is never retried: the retry would pay for a
    // second generation and discard the first attempt's billed cost.
    if (outcome.kind === "result" && outcome.result.usage?.cost.totalFromProvider === true) return undefined;
    // A rejected-field retry is free (it spends no attempt budget and is
    // bounded by the droppable tokens: once marked, a token never fires
    // again), so it is allowed even on the last attempt.
    const field =
      outcome.hadContent || signal?.aborted
        ? undefined
        : rejectedFieldIn(classified, known, model.api, payloadKeys);
    if (field) {
      // Retry at once without it, and leave it out for this model from now on.
      const first = markRejectedField(model.provider, model.baseUrl, model.id, model.api, field);
      if (first && field === RESPONSES_REASONING_TOKEN) this.onRejectedField?.(model, field);
      return { classified, delay: 0, free: true };
    }
    if (!shouldRetryStreamError(classified, outcome.hadContent, attempt, maxRetries, signal)) return undefined;
    const delay = backoffDelayMs(attempt, classified.retryAfterMs);
    if (this.exceedsMaxDelay(delay, streamOptions.maxRetryDelayMs)) return undefined;
    return { classified, delay };
  }

  private finishAttempt(
    outer: AssistantMessageEventStream,
    outcome: StreamAttemptOutcome,
    model: Model<Api>,
    signal?: AbortSignal,
  ): void {
    // Only now: the retry decision reads the whole body (it can name a refused field late).
    for (const event of outcome.buffered) outer.push(shortenEventError(event) as never);
    if (outcome.kind === "result") {
      if (outcome.result.errorMessage) outcome.result.errorMessage = shortProviderError(outcome.result.errorMessage);
      outer.end(outcome.result);
      return;
    }
    const reason = signal?.aborted || outcome.classified.class === "aborted" ? "aborted" : "error";
    this.pushStreamError(outer, model, reason, outcome.errorMessage);
  }

  private async delayBeforeRetry(
    outcome: StreamAttemptOutcome,
    plan: RetryPlan,
    attempt: number,
    maxRetries: number,
    outer: AssistantMessageEventStream,
    model: Model<Api>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    console.warn(`Agentic Chat: model stream ${plan.classified.class} (attempt ${attempt + 1}/${maxRetries}) retrying in ${plan.delay}ms: ${plan.classified.message.slice(0, 200)}`);
    return this.sleepOrAbort(outcome.buffered, outer, model, plan.delay, signal);
  }

  private exceedsMaxDelay(delay: number, maxDelay: number | undefined): boolean {
    return maxDelay !== undefined && maxDelay > 0 && delay > maxDelay;
  }

  private async sleepOrAbort(buffered: unknown[], outer: AssistantMessageEventStream, model: Model<Api>, delay: number, signal?: AbortSignal): Promise<boolean> {
    try {
      await sleepWithAbort(delay, signal);
      return true;
    } catch {
      // Stop during the wait: do not replay the buffered provider error; end
      // as the user's stop (A09-M18).
      buffered.length = 0;
      this.pushStreamError(outer, model, "aborted", "aborted");
      return false;
    }
  }

  private pushStreamError(outer: AssistantMessageEventStream, model: Model<Api>, reason: StopReason, errorMessage: string): void {
    const dummy: import("@earendil-works/pi-ai").AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: reason,
      errorMessage,
      timestamp: Date.now(),
    };
    outer.push({ type: "error", reason: reason as never, error: dummy } as never);
    outer.end(dummy);
  }
}
