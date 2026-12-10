import {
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
import { applyOpenRouterReportedCost, isOpenRouterModel, type OpenRouterUsageAccounting } from "@earendil-works/pi-ai/utils/openrouter-cost";
import { createObsidianFetcher, type WebFetcher } from "../tools/web-fetch";
import { isRecord } from "../utils/records";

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
export function createModelFetch(
  fetcher: WebFetcher = createObsidianFetcher(),
  api: "openai-completions" | "openai-responses" = "openai-completions",
): FetchFunction {
  const isResponses = api === "openai-responses";
  return async (input, init) => {
    const response = await fetcher(
      {
        url: typeof input === "string" || input instanceof URL ? input.toString() : input.url,
        method: init?.method === "GET" ? "GET" : "POST",
        headers: headersRecord(init?.headers),
        // Chat Completions forces one JSON answer (usage always arrives); Responses
        // keeps `stream: true`: `response.completed` always carries usage, and the
        // library parses the SSE body the fetcher returns whole (#587).
        body: typeof init?.body === "string" ? (isResponses ? init.body : oneAnswerBody(init.body)) : undefined,
      },
      init?.signal ?? undefined,
    );
    if (!response.status) throw new TypeError(`Network request failed: ${response.text || "no response"}`);
    // The library always asks for a stream. A gateway that ignores that and sends one JSON completion
    // is read as a stream of one chunk, so the turn still works.
    const json = response.status === 200 ? (isResponses ? responsesAsStream(response.text) : completionAsStream(response.text)) : undefined;
    if (json && "problem" in json) {
      // 1.1 failed here. Without a finish_reason check an empty "answer" would hide
      // the gateway's error; 422 shows it and is neither retried nor billed twice.
      return new Response(JSON.stringify({ error: { message: json.problem } }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    if (json) return new Response(json.sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    return new Response(response.text, { status: response.status, headers: response.headers });
  };
}

/**
 * The fetcher returns the whole body at once, so a stream gains nothing on this
 * path. Ask for one JSON answer: it always carries `usage`, while a stream
 * carries it only when the gateway honors `stream_options`; without usage the
 * cost is $0 and no spend cap can stop the turn (1.2.0 review L2). 1.1 sent
 * `stream: false` too. The library still reads a stream: the answer is turned
 * into one SSE chunk below, and a gateway that streams anyway passes through.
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

/** Status words pi-ai's Responses parser accepts; anything else is rewritten to `completed`. */
const RESPONSE_STATUSES = new Set(["completed", "incomplete", "failed", "cancelled", "in_progress", "queued"]);

/**
 * One output item, normalized for pi-ai's parser: the library throws on a
 * non-record item, on string `content`/`summary`, and on decoded-object tool
 * `arguments` (the completions converter accepts that shape; so does this).
 * Unknown items become an inert stub so `output_index` alignment is kept.
 */
function normalizeOutputItem(item: unknown): Record<string, unknown> {
  if (!isRecord(item)) return { type: "unknown" };
  const next = { ...item };
  if (next.type === "message" && typeof next.content === "string") next.content = [{ type: "output_text", text: next.content }];
  if (next.type === "reasoning") {
    if (typeof next.summary === "string") next.summary = [{ type: "summary_text", text: next.summary }];
    if (typeof next.content === "string") next.content = [{ type: "summary_text", text: next.content }];
  }
  if (next.type === "function_call" && typeof next.arguments !== "string") next.arguments = JSON.stringify(next.arguments ?? "");
  return next;
}

/**
 * A 200 body read for the Responses client: a real SSE stream (`event:` /
 * `data:` lines) passes through unchanged; one JSON `response` object (a
 * gateway that ignores `stream: true`) becomes the SSE events the library
 * reads — `response.created`, one added/done pair per output item, then the
 * terminal event for its status, carrying the whole response (and its usage).
 * The status is whitelisted to the words the library accepts, and output
 * items are normalized, so one malformed item cannot lose a valid answer.
 * Any other JSON is a problem to show, as for completions. Undefined: not
 * JSON at all, so the library reads (and fails on) the body itself. Event
 * names follow pi-ai's `processResponsesStream`.
 */
function responsesAsStream(text: string): { sse: string } | { problem: string } | undefined {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("event:") || trimmed.startsWith("data:")) return undefined;
  // The body beats the header: a JSON object is one response (or an error to
  // show) even when a sloppy gateway labels it `text/event-stream`.
  if (!trimmed.startsWith("{")) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isRecord(body)) return undefined;
  if (body.object !== "response") {
    const error = isRecord(body.error) && typeof body.error.message === "string" ? body.error.message : undefined;
    return { problem: error ?? "The gateway answered 200 without a response." };
  }
  if (!Array.isArray(body.output)) return { problem: "The gateway answered 200 without a response output." };
  const status = typeof body.status === "string" && RESPONSE_STATUSES.has(body.status) ? body.status : "completed";
  const response: Record<string, unknown> = { ...body, status, output: body.output.map(normalizeOutputItem) };
  const events: Array<Record<string, unknown>> = [{ type: "response.created", response }];
  (response.output as Array<Record<string, unknown>>).forEach((item, index) => {
    events.push({ type: "response.output_item.added", output_index: index, item });
    events.push({ type: "response.output_item.done", output_index: index, item });
  });
  const terminal = status === "incomplete" ? "response.incomplete" : status === "failed" || status === "cancelled" ? "response.failed" : "response.completed";
  events.push({ type: terminal, response });
  return { sse: events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("") };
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
export function obsidianOpenAICompletionsApi(): ProviderStreams {
  const base = openAICompletionsApi();
  const defaultFetch = createModelFetch();
  return {
    stream: (model, context, options) =>
      guarded(model, () => base.stream(model, context, gatewayOptions(model, options, defaultFetch))),
    streamSimple: (model, context, options) =>
      guarded(model, () => base.streamSimple(model, context, gatewayOptions(model, options, defaultFetch))),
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
  const billed = isOpenRouterModel(model);
  const fetch = billed ? capturingFetch(options?.fetch ?? defaultFetch, captured) : (options?.fetch ?? defaultFetch);
  const inner = guarded(model, () => run(gatewayOptions(model, { ...options, fetch }, defaultFetch)));
  return billed ? billedCostStream(model, inner, captured) : inner;
}

/**
 * Wrap a fetch so the terminal event's raw `usage` (with OpenRouter's billed
 * cost) is kept for this request. The clone read is raced against the abort
 * signal: production fetches return the whole body at once, but a caller
 * passing a real streaming fetch must not wait for EOF here — on abort the
 * capture is simply skipped and the catalog estimate stands.
 */
function capturingFetch(fetchImpl: FetchFunction, captured: { reported?: OpenRouterUsageAccounting }): FetchFunction {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    try {
      captured.reported = reportedCostFromBody(await readWithAbort(response.clone().text(), init?.signal ?? undefined)) ?? captured.reported;
    } catch {
      // An unreadable (or aborted) body keeps the catalog estimate; the turn itself still runs.
    }
    return response;
  };
}

function readWithAbort(read: Promise<string>, signal?: AbortSignal): Promise<string> {
  if (!signal) return read;
  const abortError = (): Error => (signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    read.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * The raw OpenRouter accounting of a Responses body: the terminal event's
 * `usage`, or a lone JSON response's. SSE events are assembled from their
 * `data:` lines (a gateway may split one event over several lines, as the
 * SDK joins them), and a `response.failed` terminal counts too: a failed
 * turn can still be billed.
 */
function reportedCostFromBody(text: string): OpenRouterUsageAccounting | undefined {
  let reported: OpenRouterUsageAccounting | undefined;
  const consider = (usage: unknown): void => {
    if (isRecord(usage) && "cost" in usage) reported = usage as unknown as OpenRouterUsageAccounting;
  };
  const considerEvent = (event: unknown): void => {
    if (
      isRecord(event) &&
      (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") &&
      isRecord(event.response)
    ) {
      consider(event.response.usage);
    }
  };
  let dataLines: string[] = [];
  const flush = (): void => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n").trim();
    dataLines = [];
    if (!data || data === "[DONE]") return;
    try {
      considerEvent(JSON.parse(data));
    } catch {
      // A non-JSON event is not an accounting record.
    }
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5));
    else if (line === "") flush();
  }
  flush();
  if (reported) return reported;
  try {
    const body: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (isRecord(body) && body.object === "response") consider(body.usage);
  } catch {
    // Not one JSON response either.
  }
  return reported;
}

/**
 * Apply the billed cost to the final message before the `done` event and the
 * result go out. Idempotent: the helper assigns the total. The final message
 * is captured from the `done`/`error` event itself, so the wrapper never
 * depends on `inner.result()` settling; any throw ends the outer stream with
 * an error event instead of hanging the turn (pi-ai's own forwarding wrapper
 * guards the same way).
 */
function billedCostStream(
  model: Model<Api>,
  inner: AssistantMessageEventStream,
  captured: { reported?: OpenRouterUsageAccounting },
): AssistantMessageEventStream {
  const outer = createAssistantMessageEventStream();
  void (async () => {
    let final: AssistantMessage | undefined;
    try {
      for await (const event of inner) {
        if (event.type === "done") {
          final = event.message;
          if (captured.reported) applyOpenRouterReportedCost(event.message.usage, captured.reported);
        } else if (event.type === "error") {
          final = event.error;
        }
        outer.push(event);
      }
      final ??= await inner.result();
    } catch (error) {
      if (!final) {
        final = syntheticErrorMessage(model, error instanceof Error ? error.message : String(error));
        outer.push({ type: "error", reason: "error", error: final });
      }
    }
    if (captured.reported) applyOpenRouterReportedCost(final.usage, captured.reported);
    outer.end(final);
  })();
  return outer;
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
      `Base URL "${model.baseUrl}" is not a valid http(s) URL. Fix it in Settings → Models → Base URL.`,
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
