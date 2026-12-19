import {
  calculateCost,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ProviderStreams,
  type SimpleStreamOptions,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { applyOpenRouterReportedCost, type OpenRouterUsageAccounting } from "@earendil-works/pi-ai/utils/openrouter-cost";
import { createObsidianFetcher, type WebFetcher } from "../tools/web-fetch";
import { isRecord } from "../utils/records";
import { noticeSafeUrl } from "../utils/url";
import { responsesAsStream } from "./openai-compatible-responses-body";

type FetchFunction = typeof fetch;

/**
 * A `fetch` over a {@link WebFetcher}, for the model library's OpenAI client.
 *
 * Production passes Obsidian's `requestUrl`: it is not subject to renderer CORS
 * or Electron proxy handling, and it works on a phone. It returns the whole
 * body at once, so a streamed answer arrives in one piece, as before.
 *
 * A fetcher answers a network failure with status 0; real `fetch` throws a
 * `TypeError` there, which is what the client and the retry policy expect.
 */
const MODEL_REQUEST_TIMEOUT_MS = 90_000;
const MISSING_USAGE_HEADER = "x-agentic-chat-missing-usage";

export function createModelFetch(
  fetcher: WebFetcher = createObsidianFetcher(MODEL_REQUEST_TIMEOUT_MS),
  api: "openai-completions" | "openai-responses" = "openai-completions",
  options: { oneAnswer?: boolean } = {},
): FetchFunction {
  const readJson = api === "openai-responses" ? responsesAsStream : completionAsStream;
  return async (input, init) => {
    const response = await fetcher(
      {
        url: typeof input === "string" || input instanceof URL ? input.toString() : input.url,
        method: init?.method === "GET" ? "GET" : "POST",
        headers: headersRecord(init?.headers),
        body: requestBody(init?.body, options.oneAnswer),
      },
      init?.signal ?? undefined,
    );
    if (!response.status) throw new TypeError(`Network request failed: ${response.text || "no response"}`);
    // The library always asks for a stream. A gateway that ignores that and sends one JSON answer
    // is read as a stream of one chunk, so the turn still works.
    const json = response.status === 200 ? readJson(response.text) : undefined;
    if (json && "problem" in json) {
      // 1.1 failed here. Without a finish_reason check an empty "answer" would hide
      // the gateway's error; 422 shows it and is neither retried nor billed twice.
      return new Response(JSON.stringify({ error: { message: json.problem } }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    if (response.status === 200 && !json && !hasCompletionEvent(response.text)) {
      return new Response(JSON.stringify({ error: { message: "The gateway answered 200 without a completion event." } }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    const missingUsage = response.status === 200 && !hasReportedUsage(response.text) && !(json && hasReportedUsage(json.sse));
    const usageHeader: Record<string, string> = missingUsage ? { [MISSING_USAGE_HEADER]: "1" } : {};
    if (json) return new Response(json.sse, { status: 200, headers: { "content-type": "text/event-stream", ...usageHeader } });
    return new Response(response.text, { status: response.status, headers: { ...response.headers, ...usageHeader } as Record<string, string> });
  };
}

function hasReportedUsage(text: string): boolean {
  const whole = text.trim();
  if (whole.startsWith("{")) {
    try {
      if (usageInRecord(JSON.parse(whole))) return true;
    } catch {
      // Fall through to SSE line parsing.
    }
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      if (usageInRecord(JSON.parse(data))) return true;
    } catch {
      // Partial or non-JSON event line.
    }
  }
  return false;
}

function usageInRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (isRecord(value.usage)) return true;
  return isRecord(value.response) && isRecord(value.response.usage);
}

function requestBody(body: unknown, oneAnswer: boolean | undefined): string | undefined {
  if (typeof body !== "string") return undefined;
  return oneAnswer === false ? body : oneAnswerBody(body);
}

/** A real SSE body has at least one parseable JSON `data:` event (not only comments or [DONE]). */
function hasCompletionEvent(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return true;
    } catch {
      // A partial line is not a completion event.
    }
  }
  return false;
}

/**
 * The fetcher returns the whole body at once, so a stream gains nothing on this
 * path — for either format. Ask for one JSON answer: it always carries
 * `usage`, while a stream carries it only when the gateway honors
 * `stream_options` (Completions) or repeats it on the terminal event
 * (Responses); without usage the cost is $0 and no spend cap can stop the
 * turn (1.2.0 review L2). The library still reads a stream: the answer is
 * turned into SSE below, and a gateway that streams anyway passes through.
 */
function oneAnswerBody(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!isRecord(parsed) || parsed.stream !== true) return body;
  const { stream_options: _streamOptions, ...request } = parsed;
  return JSON.stringify({ ...request, stream: false });
}

/**
 * A 200 JSON body read for the library: one `chat.completion` becomes an SSE
 * body of a single chunk; any other JSON object (an error body, a choice with
 * no message) is a problem to show. Undefined: not JSON, so it is a real SSE
 * stream. The library reads a delta as strings, so content parts become text
 * and decoded tool arguments become JSON text, as 1.1 accepted them.
 */
function completionAsStream(text: string): { sse: string } | { problem: string } | undefined {
  if (!text.trimStart().startsWith("{")) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isRecord(body)) return undefined;
  if (!Array.isArray(body.choices)) {
    const error = isRecord(body.error) && typeof body.error.message === "string" ? body.error.message : undefined;
    return { problem: error ?? "The gateway answered 200 without a completion." };
  }
  if (body.choices.length === 0) return { problem: "The gateway answered 200 with no choices." };
  if (body.choices.some((choice: unknown) => !isRecord(choice) || !isRecord(choice.message))) {
    return { problem: "The gateway answered with a choice that has no message." };
  }
  const choices = (body.choices as Array<Record<string, unknown>>).map((choice, index) => {
    const { tool_calls: toolCalls, content, ...message } = choice.message as Record<string, unknown>;
    const delta = {
      ...message,
      ...(content === undefined || content === null ? {} : { content: contentText(content) }),
      ...(Array.isArray(toolCalls) ? { tool_calls: toolCalls.map((call, at) => toolCallDelta(call, at)) } : {}),
    };
    return { index: choice.index ?? index, delta, finish_reason: choice.finish_reason ?? "stop" };
  });
  const chunk = { ...body, object: "chat.completion.chunk", choices };
  return { sse: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n` };
}

/** A string, or the text of an array of content parts. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content);
  return content
    .map((part) => (typeof part === "string" ? part : isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function toolCallDelta(call: unknown, index: number): Record<string, unknown> {
  if (!isRecord(call)) return { index };
  const fn = isRecord(call.function) ? call.function : undefined;
  const args = fn?.arguments;
  return {
    index,
    ...call,
    ...(fn ? { function: { ...fn, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) } } : {}),
  };
}

function headersRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

/**
 * The `openai-completions` API for self-hosted OpenAI-compatible gateways: the
 * model library's own request builder and parser, over `requestUrl` unless the
 * caller passes another `fetch` (the proxy).
 */
export function obsidianOpenAICompletionsApi(options: { oneAnswer?: boolean } = {}): ProviderStreams {
  const base = openAICompletionsApi();
  const defaultFetch = createModelFetch(undefined, "openai-completions", options);
  return {
    stream: (model, context, options) =>
      completionsStream(model, options, defaultFetch, (opts) => base.stream(model, context, opts)),
    streamSimple: (model, context, options) =>
      completionsStream(model, options, defaultFetch, (opts) => base.streamSimple(model, context, opts)),
  };
}

/**
 * The `openai-responses` API for a Responses gateway (#587): the library's
 * own Responses client over `requestUrl`, with the same base-URL guard and
 * unknown-cap rule as completions. On an OpenRouter host the billed cost
 * replaces the catalog estimate: pi-ai's Responses client does not apply
 * `applyOpenRouterReportedCost` (its Completions client does), so the raw
 * `usage` of the terminal event is captured per request here and applied to
 * the final message. Remove this wrapper when pi-ai's `openai-responses`
 * client applies the reported cost itself — applying twice is idempotent
 * (the helper assigns the total), so either order is safe in between.
 */
export function obsidianOpenAIResponsesApi(): ProviderStreams {
  const base = openAIResponsesApi();
  const defaultFetch = createModelFetch(undefined, "openai-responses");
  return {
    stream: (model, context, options) =>
      responsesStream(model, options, defaultFetch, (opts) => base.stream(model, context, opts)),
    streamSimple: (model, context, options) =>
      responsesStream(model, options, defaultFetch, (opts) => base.streamSimple(model, context, opts)),
  };
}

function responsesStream(
  model: Model<Api>,
  options: StreamOptions | SimpleStreamOptions | undefined,
  defaultFetch: FetchFunction,
  run: (options: StreamOptions | SimpleStreamOptions) => AssistantMessageEventStream,
): AssistantMessageEventStream {
  // The capture is per request, so parallel subagent turns never share it.
  const captured: { reported?: OpenRouterUsageAccounting } = {};
  const missingUsage = { value: false };
  const callerOnEvent = options?.onProviderStreamEvent;
  const withCapture: StreamOptions | SimpleStreamOptions = {
    ...probeMissingUsage(options, () => { missingUsage.value = true; }),
    onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
      captureTerminalUsage(data, captured);
      await callerOnEvent?.(data, eventModel);
    },
  };
  const inner = guarded(model, () => run(gatewayOptions(model, withCapture, defaultFetch)));
  return capturedUsageStream(model, inner, captured, missingUsage);
}

/**
 * The exact OpenRouter host (or a subdomain), never a substring: pi-ai's
 * `isOpenRouterModel` matches `openrouter.ai` anywhere in the URL, so a
 * look-alike gateway could replace the catalog estimate with its own `cost`
 * (including $0, which the spend caps would then never see). Both formats
 * trust a reported cost only on this host.
 */
function isOpenRouterHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

const TERMINAL_RESPONSE_TYPES = new Set(["response.completed", "response.incomplete", "response.failed"]);

/** Keep a terminal event's raw `usage` for this request, on any host: a failed turn can still be billed. */
function captureTerminalUsage(data: unknown, captured: { reported?: OpenRouterUsageAccounting }): void {
  if (!isRecord(data) || typeof data.type !== "string" || !TERMINAL_RESPONSE_TYPES.has(data.type) || !isRecord(data.response)) return;
  if (isRecord(data.response.usage)) {
    captured.reported = data.response.usage as unknown as OpenRouterUsageAccounting;
  }
}

/** A finite token count from a reported usage object, or 0. */
function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Apply a captured terminal usage to the final message. The token counts are
 * copied only when pi-ai left them at zero (a `response.failed` turn throws
 * before pi-ai copies usage), mapped as pi-ai's own finalize does (input minus
 * cached and cache-write tokens). The reported cost is trusted only on an exact
 * OpenRouter host; elsewhere the catalog cost is computed from the tokens.
 */
function applyCapturedUsage(model: Model<Api>, usage: AssistantMessage["usage"], reported: OpenRouterUsageAccounting): void {
  if (usage.totalTokens === 0 && usage.input === 0 && usage.output === 0) {
    const raw = reported as unknown as Record<string, unknown>;
    const inDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
    const cachedTokens = tokenCount(inDetails.cached_tokens);
    const cacheWriteTokens = tokenCount(inDetails.cache_write_tokens);
    usage.input = Math.max(0, tokenCount(raw.input_tokens) - cachedTokens - cacheWriteTokens);
    usage.output = tokenCount(raw.output_tokens);
    usage.cacheRead = cachedTokens;
    usage.cacheWrite = cacheWriteTokens;
    usage.reasoning = tokenCount(isRecord(raw.output_tokens_details) ? raw.output_tokens_details.reasoning_tokens : undefined);
    usage.totalTokens = tokenCount(raw.total_tokens);
    // A failed turn has no cost yet, and may report none. A finished turn keeps pi-ai's (service tier included).
    calculateCost(model, usage);
  }
  if (isOpenRouterHost(model.baseUrl)) applyOpenRouterReportedCost(usage, reported);
}

/**
 * Forward a stream, applying `apply` to the final message before the
 * `done`/`error` event (and the result) goes out, so a live consumer sees
 * the applied values at event time. The final message is captured from the
 * terminal event itself, so the wrapper never depends on `inner.result()`
 * settling; any throw ends the outer stream with an error event instead of
 * hanging the turn (pi-ai's own forwarding wrapper guards the same way).
 * Applying again after the loop is the safety net for a synthetic final
 * message; every apply used here is idempotent.
 */
function forwardFinalMessages(
  model: Model<Api>,
  inner: AssistantMessageEventStream,
  apply: (message: AssistantMessage) => void,
  missingUsage?: { value: boolean },
): AssistantMessageEventStream {
  const outer = createAssistantMessageEventStream();
  void (async () => {
    let final: AssistantMessage | undefined;
    try {
      for await (const event of inner) {
        if (event.type === "done") {
          final = event.message;
          apply(final);
          markMissingUsage(model, final, missingUsage?.value);
        } else if (event.type === "error") {
          final = event.error;
          apply(final);
          markMissingUsage(model, final, missingUsage?.value);
        }
        outer.push(event);
      }
      if (!final) {
        // The inner stream ended without a terminal event: `inner.result()`
        // would never settle (pi-ai resolves it only for a defined result),
        // so end with a visible error instead of hanging the turn.
        final = syntheticErrorMessage(model, "The model stream ended without a final message.");
        outer.push({ type: "error", reason: "error", error: final });
      }
    } catch (error) {
      if (!final) {
        final = syntheticErrorMessage(model, error instanceof Error ? error.message : String(error));
        outer.push({ type: "error", reason: "error", error: final });
      }
    }
    apply(final);
    markMissingUsage(model, final, missingUsage?.value);
    outer.end(final);
  })();
  return outer;
}

/**
 * A priced model whose successful reply carries no token usage (for example a
 * gateway that streams despite `stream: false` and drops `stream_options`)
 * has an unknown cost, never a known $0 (A10-M6). The composer and cap warning
 * read this marker instead of treating the zero as free.
 */
function markMissingUsage(model: Model<Api>, message: AssistantMessage, missingUsage = false): void {
  if (!missingUsage) return;
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  const cost = model.cost as { input?: number; output?: number } | undefined;
  if (!cost || ((cost.input ?? 0) <= 0 && (cost.output ?? 0) <= 0)) return;
  const usage = message.usage as AssistantMessage["usage"] & { unknown?: boolean; cost?: AssistantMessage["usage"]["cost"] & { unknown?: boolean } };
  if (!usage?.cost) return;
  if ((usage.input ?? 0) > 0 || (usage.output ?? 0) > 0 || (usage.totalTokens ?? 0) > 0) return;
  usage.unknown = true;
  usage.cost.unknown = true;
}

/** Put the captured terminal usage (tokens of a failed turn, and the cost) on the final message. */
function capturedUsageStream(
  model: Model<Api>,
  inner: AssistantMessageEventStream,
  captured: { reported?: OpenRouterUsageAccounting },
  missingUsage?: { value: boolean },
): AssistantMessageEventStream {
  return forwardFinalMessages(model, inner, (message) => {
    if (captured.reported) applyCapturedUsage(model, message.usage, captured.reported);
  }, missingUsage);
}

/**
 * Chat Completions with pi-ai's substring cost trust undone off the exact
 * OpenRouter host: pi-ai replaces the catalog estimate with a reported
 * `cost` whenever the URL merely contains `openrouter.ai`, so recompute the
 * catalog cost on the final message there. On the exact host, pi-ai's trust
 * is correct and the stream passes through.
 */
function completionsStream(
  model: Model<Api>,
  options: StreamOptions | SimpleStreamOptions | undefined,
  defaultFetch: FetchFunction,
  run: (options: StreamOptions | SimpleStreamOptions) => AssistantMessageEventStream,
): AssistantMessageEventStream {
  const missingUsage = { value: false };
  const inner = guarded(model, () => run(gatewayOptions(model, probeMissingUsage(options, () => { missingUsage.value = true; }), defaultFetch)));
  const onOpenRouter = isOpenRouterHost(model.baseUrl);
  return forwardFinalMessages(model, inner, (message) => {
    if (!onOpenRouter) calculateCost(model, message.usage);
  }, missingUsage);
}

type ProviderOnResponse = NonNullable<StreamOptions["onResponse"]>;

function probeMissingUsage<T extends StreamOptions | SimpleStreamOptions>(options: T | undefined, mark: () => void): T {
  const caller = options?.onResponse;
  return {
    ...options,
    onResponse: async (response: Parameters<ProviderOnResponse>[0], responseModel: Parameters<ProviderOnResponse>[1]) => {
      if (response.headers[MISSING_USAGE_HEADER] === "1") mark();
      await caller?.(response, responseModel);
    },
  } as T;
}

function gatewayOptions<T extends StreamOptions | SimpleStreamOptions>(
  model: Model<Api>,
  options: T | undefined,
  defaultFetch: FetchFunction,
): T {
  const onPayload = options?.onPayload;
  return {
    ...options,
    fetch: options?.fetch ?? defaultFetch,
    // An unknown max output (0) sends no limit, so the gateway keeps its own
    // default. The library would send its 1-token floor instead.
    onPayload: async (payload: unknown, payloadModel: Model<Api>) => {
      const next = (await onPayload?.(payload, payloadModel)) ?? payload;
      if (model.maxTokens > 0 || !isRecord(next)) return next;
      const { max_tokens: _maxTokens, max_completion_tokens: _maxCompletionTokens, max_output_tokens: _maxOutputTokens, ...rest } = next;
      return rest;
    },
  } as T;
}

/** Fail before the request: a relative URL gives a cryptic provider error (chaos A16). */
function guarded(model: Model<Api>, run: () => AssistantMessageEventStream): AssistantMessageEventStream {
  if (!isHttpUrl(model.baseUrl)) {
    return errorStream(
      model,
      `Base URL "${noticeSafeUrl(model.baseUrl)}" is not a valid http(s) URL. Fix it in Settings → Models → Base URL.`,
    );
  }
  try {
    return run();
  } catch (error) {
    return errorStream(model, error instanceof Error ? error.message : String(error));
  }
}

function errorStream(model: Model<Api>, errorMessage: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const message = syntheticErrorMessage(model, errorMessage);
  stream.push({ type: "error", reason: "error", error: message });
  stream.end(message);
  return stream;
}

/** An empty assistant message carrying one error, in the shape the library streams emit. */
function syntheticErrorMessage(model: Model<Api>, errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}
