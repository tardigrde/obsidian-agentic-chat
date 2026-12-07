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
        body: typeof init?.body === "string" ? init.body : undefined,
      },
      init?.signal ?? undefined,
    );
    if (!response.status) throw new TypeError(`Network request failed: ${response.text || "no response"}`);
    // The library always asks for a stream. A gateway that ignores that and sends one JSON completion
    // is read as a stream of one chunk, so the turn still works.
    const asStream = response.status === 200 ? completionAsStream(response.text) : undefined;
    if (asStream) return new Response(asStream, { status: 200, headers: { "content-type": "text/event-stream" } });
    return new Response(response.text, { status: response.status, headers: response.headers });
  };
}

/** One `chat.completion` JSON body as an SSE body of a single chunk; undefined when the body is not one. */
function completionAsStream(text: string): string | undefined {
  if (!text.trimStart().startsWith("{")) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(body) || !Array.isArray(body.choices)) return undefined;
  const choices = body.choices.map((choice: unknown, index: number) => {
    if (!isRecord(choice) || !isRecord(choice.message)) return choice;
    const { tool_calls: toolCalls, ...message } = choice.message;
    const delta = {
      ...message,
      ...(Array.isArray(toolCalls) ? { tool_calls: toolCalls.map((call, at) => ({ index: at, ...(isRecord(call) ? call : {}) })) } : {}),
    };
    return { index: choice.index ?? index, delta, finish_reason: choice.finish_reason ?? "stop" };
  });
  const chunk = { ...body, object: "chat.completion.chunk", choices };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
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
