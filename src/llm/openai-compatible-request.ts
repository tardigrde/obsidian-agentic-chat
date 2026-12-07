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
export function createModelFetch(fetcher: WebFetcher = createObsidianFetcher()): FetchFunction {
  return async (input, init) => {
    const response = await fetcher(
      {
        url: typeof input === "string" || input instanceof URL ? input.toString() : input.url,
        method: init?.method === "GET" ? "GET" : "POST",
        headers: headersRecord(init?.headers),
        body: typeof init?.body === "string" ? oneAnswerBody(init.body) : undefined,
      },
      init?.signal ?? undefined,
    );
    if (!response.status) throw new TypeError(`Network request failed: ${response.text || "no response"}`);
    // The library always asks for a stream. A gateway that ignores that and sends one JSON completion
    // is read as a stream of one chunk, so the turn still works.
    const json = response.status === 200 ? completionAsStream(response.text) : undefined;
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
    body = JSON.parse(text);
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
      const { max_tokens: _maxTokens, max_completion_tokens: _maxCompletionTokens, ...rest } = next;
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
  const message: AssistantMessage = {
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
  stream.push({ type: "error", reason: "error", error: message });
  stream.end(message);
  return stream;
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}
