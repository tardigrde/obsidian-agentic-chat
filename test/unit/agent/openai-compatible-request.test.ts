import { describe, expect, it } from "vitest";
import { normalizeContext, type Context, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { buildModel, type ModelConfig } from "../../../src/llm/models";
import { createModelFetch, obsidianOpenAICompletionsApi, obsidianOpenAIResponsesApi } from "../../../src/llm/openai-compatible-request";
import { isPriceUnknown } from "../../../src/agent/cost";
import { clearPricingCacheForTests, seedPricingCacheForTests } from "../../../src/llm/pricing-cache";
import type { WebFetcher, WebHttpRequest } from "../../../src/tools/web-fetch";

const privacy = { denyDataCollection: true, requireZDR: true, allowFallbacks: false };

function model(overrides: Partial<ModelConfig> = {}) {
  return buildModel({
    provider: "openai-compatible",
    modelId: "gemini-3.1-flash-lite",
    privacy,
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "https://llm.example/api",
    openaiCompatibleApiFormat: "chat-completions",
    ...overrides,
  });
}

function responsesModel(overrides: Partial<ModelConfig> = {}) {
  return buildModel({
    provider: "openai-compatible",
    modelId: "muse-ember-1.1",
    privacy,
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "https://llm.example/v1",
    openaiCompatibleApiFormat: "responses",
    ...overrides,
  });
}

/** One SSE body, the way a gateway streams a chat completion. */
function sse(...chunks: object[]): string {
  return [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"].join("");
}

function chunk(delta: object, finishReason: string | null = null, extra: object = {}) {
  return { id: "c1", object: "chat.completion.chunk", model: "gemini-3.1-flash-lite", choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra };
}

const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };

function recorder(status = 200, text = sse(chunk({ content: "pong" }), chunk({}, "stop", { usage }))) {
  const requests: WebHttpRequest[] = [];
  const fetcher: WebFetcher = async (request) => {
    requests.push(request);
    return { status, text, headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" } };
  };
  return { requests, fetch: createModelFetch(fetcher), body: (index = 0) => JSON.parse(requests[index]?.body ?? "{}") as Record<string, unknown> };
}

async function run(m: ReturnType<typeof model>, context: Context, options: SimpleStreamOptions) {
  const stream = obsidianOpenAICompletionsApi().streamSimple(m, normalizeContext(context), options);
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

const ping: Context = { messages: [{ role: "user", content: "ping", timestamp: 1 }] };

describe("a Base URL that is not a URL (chaos A16)", () => {
  it("fails the turn with a message that names the setting, and sends nothing", async () => {
    const rec = recorder();
    const { result } = await run(model({ openaiCompatibleBaseUrl: "llm.example/api" }), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toContain('Base URL "(invalid URL)" is not a valid http(s) URL');
    expect(result.errorMessage).toContain("Settings");
    expect(rec.requests).toHaveLength(0);
  });

  it("does not echo a URL password into the session message", async () => {
    const rec = recorder();
    const { result } = await run(model({ openaiCompatibleBaseUrl: "//user:secretpass@127.0.0.1:3000/v1" }), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toContain("is not a valid http(s) URL");
    expect(result.errorMessage).not.toContain("secretpass");
    expect(rec.requests).toHaveLength(0);
  });
});

describe("a gateway that answers with one JSON completion instead of a stream", () => {
  const completion = (message: object, finish = "stop") =>
    JSON.stringify({ id: "c1", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: finish }], usage });

  it("still gives the text and the usage", async () => {
    const rec = recorder(200, completion({ role: "assistant", content: "pong" }));
    const { result } = await run(model(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "pong" }]);
    expect(result.usage.totalTokens).toBe(4);
  });

  it("still gives a tool call", async () => {
    const call = { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.md"}' } };
    const rec = recorder(200, completion({ role: "assistant", content: null, tool_calls: [call] }, "tool_calls"));
    const { result } = await run(model(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toMatchObject([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.md" } }]);
  });

  it("leaves a real stream alone", async () => {
    const rec = recorder();
    const { result } = await run(model(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.content).toEqual([{ type: "text", text: "pong" }]);
  });

  it("leaves a 200 body that is not a completion alone: the turn fails, it does not read as an empty answer", async () => {
    const rec = recorder(200, JSON.stringify({ error: { message: "quota exceeded" } }));
    const { result } = await run(model(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toBeTruthy();
  });

  it("names a choice with no message as the gateway's problem, not an empty answer (1.2.0 L6)", async () => {
    const rec = recorder(200, JSON.stringify({ id: "c1", object: "chat.completion", model: "m", choices: [{ index: 0, finish_reason: "stop" }], usage }));
    const { result } = await run(model(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toContain("a choice that has no message");
  });
});

describe("OpenAI-compatible requests over requestUrl", () => {
  it("posts a chat completion with the key and emits the text and usage", async () => {
    const rec = recorder();
    const { result } = await run(model(), ping, { apiKey: "test-key", temperature: 0.2, fetch: rec.fetch });

    expect(rec.requests[0]?.url).toBe("https://llm.example/api/chat/completions");
    expect(rec.requests[0]?.method).toBe("POST");
    expect(rec.requests[0]?.headers?.authorization).toBe("Bearer test-key");
    // One JSON answer on the wire: it always carries usage (L2); the library still reads a stream.
    expect(rec.body()).toMatchObject({ model: "gemini-3.1-flash-lite", temperature: 0.2, stream: false });
    expect(rec.body()).not.toHaveProperty("stream_options");
    expect(result.content).toEqual([{ type: "text", text: "pong" }]);
    expect(result.usage.totalTokens).toBe(4);
  });

  it("sends no max_tokens while the model's max output is unknown", async () => {
    const rec = recorder();
    await run(model(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(rec.body()).not.toHaveProperty("max_tokens");
  });

  it("posts under /api for a bare OpenWebUI root, and never doubles a pasted endpoint", async () => {
    const root = recorder();
    await run(model({ openaiCompatibleBaseUrl: "https://openwebui.example.com/" }), ping, { apiKey: "k", fetch: root.fetch });
    expect(root.requests[0]?.url).toBe("https://openwebui.example.com/api/chat/completions");

    const pasted = recorder();
    await run(model({ openaiCompatibleBaseUrl: "https://llm.example/v1/chat/completions/" }), ping, { apiKey: "k", fetch: pasted.fetch });
    expect(pasted.requests[0]?.url).toBe("https://llm.example/v1/chat/completions");
  });

  it("sends the transcript's tools and emits a returned tool call", async () => {
    const rec = recorder(
      200,
      sse(
        chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.md"}' } }] }),
        chunk({}, "tool_calls", { usage }),
      ),
    );
    const context: Context = {
      tools: [{ name: "read", description: "Read a note", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never }],
      messages: [{ role: "user", content: "read a.md", timestamp: 1 }],
    };
    const { result } = await run(model(), context, { apiKey: "k", fetch: rec.fetch });

    expect((rec.body().tools as Array<{ function: { name: string } }>)[0]?.function.name).toBe("read");
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.md" } }));
  });

  it("keeps a tools field on follow-up turns that replay tool calls", async () => {
    const rec = recorder();
    const context: Context = {
      messages: [
        { role: "user", content: "read a.md", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.md" } }],
          api: "openai-completions",
          provider: "openai-compatible",
          model: "gemini-3.1-flash-lite",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: 2,
        },
        { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "hi" }], isError: false, timestamp: 3 },
      ],
    };
    await run(model(), context, { apiKey: "k", fetch: rec.fetch });
    expect(rec.body().tools).toEqual([]);
  });

  it("surfaces a gateway error with its detail", async () => {
    const rec = recorder(400, JSON.stringify({ error: { message: "model not found" } }));
    const { result } = await run(model(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("model not found");
  });

  it("reports a network failure as a thrown fetch error, not an HTTP status", async () => {
    const fetchImpl = createModelFetch(async () => ({ status: 0, text: "getaddrinfo ENOTFOUND llm.example", headers: {} }));
    await expect(fetchImpl("https://llm.example/api/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(/ENOTFOUND/);
  });

  it("passes the abort signal to the fetcher", async () => {
    let received: AbortSignal | undefined;
    const fetchImpl = createModelFetch(async (_request, signal) => {
      received = signal;
      return { status: 200, text: "{}", headers: {} };
    });
    const controller = new AbortController();
    await fetchImpl("https://llm.example/api/models", { method: "GET", signal: controller.signal });
    expect(received).toBe(controller.signal);
  });
});

/** One Responses SSE body, the way a /responses gateway streams (`event:` + `data:`). */
function responsesSse(events: Array<Record<string, unknown>>): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function responseObject(output: unknown[], usageExtra: Record<string, unknown> = {}, status = "completed") {
  return {
    id: "resp_1",
    object: "response",
    status,
    model: "muse-ember-1.1",
    output,
    usage: {
      input_tokens: 12,
      output_tokens: 5,
      total_tokens: 17,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 3 },
      ...usageExtra,
    },
  };
}

const textItem = (text: string) => ({
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

function textSse(text: string, usageExtra: Record<string, unknown> = {}): string {
  const running = { ...responseObject([], usageExtra), status: "in_progress", output: [] };
  const final = responseObject([textItem(text)], usageExtra);
  return responsesSse([
    { type: "response.created", response: running },
    { type: "response.output_item.added", output_index: 0, item: { ...textItem(""), content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: textItem(text) },
    { type: "response.completed", response: final },
  ]);
}

function responsesRecorder(status = 200, text = textSse("pong")) {
  const requests: WebHttpRequest[] = [];
  const fetcher: WebFetcher = async (request) => {
    requests.push(request);
    return { status, text, headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" } };
  };
  return { requests, fetch: createModelFetch(fetcher, "openai-responses"), body: (index = 0) => JSON.parse(requests[index]?.body ?? "{}") as Record<string, unknown> };
}

async function runResponses(m: ReturnType<typeof responsesModel>, context: Context, options: SimpleStreamOptions) {
  const stream = obsidianOpenAIResponsesApi().streamSimple(m, normalizeContext(context), options);
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

describe("OpenAI Responses requests over requestUrl (#587 S5)", () => {
  it("posts to /responses asking for one JSON answer, and reads the text and usage", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder();
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "test-key", fetch: rec.fetch });
    expect(rec.requests[0]?.url).toBe("https://llm.example/v1/responses");
    expect(rec.requests[0]?.headers?.authorization).toBe("Bearer test-key");
    expect(rec.body()).toMatchObject({ model: "muse-ember-1.1", stream: false });
    expect(rec.body()).not.toHaveProperty("max_output_tokens");
    expect(rec.body()).not.toHaveProperty("max_tokens");
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);
    expect(result.usage).toMatchObject({ input: 10, output: 5, cacheRead: 2, totalTokens: 17 });
  });

  it("reads a tool call from a Responses stream", async () => {
    clearPricingCacheForTests();
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "", status: "in_progress" };
    const done = { ...call, arguments: '{"path":"a.md"}', status: "completed" };
    const final = responseObject([done]);
    const rec = responsesRecorder(
      200,
      responsesSse([
        { type: "response.created", response: { ...responseObject([]), status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item: call },
        { type: "response.function_call_arguments.delta", output_index: 0, call_id: "call_1", name: "read", delta: '{"path":"a.md"}' },
        { type: "response.output_item.done", output_index: 0, item: done },
        { type: "response.completed", response: final },
      ]),
    );
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a.md" } }));
  });

  it("reads one JSON response through the stream: false path", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, JSON.stringify(responseObject([textItem("pong")])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(rec.body()).toMatchObject({ stream: false });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);
    expect(result.usage).toMatchObject({ input: 10, output: 5, totalTokens: 17 });
  });

  it("keeps the text of content parts without an output_text type", async () => {
    clearPricingCacheForTests();
    for (const part of [{ text: "pong" }, { type: "text", text: "pong" }, { type: "output_text", content: "pong" }]) {
      const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [part] };
      const rec = responsesRecorder(200, JSON.stringify(responseObject([item])));
      const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
      expect(result.errorMessage).toBeUndefined();
      expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);
    }
  });

  it("keeps the text of a single-object JSON content", async () => {
    clearPricingCacheForTests();
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: { type: "output_text", text: "pong" } };
    const rec = responsesRecorder(200, JSON.stringify(responseObject([item])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);
  });

  it("does not replay a missing message id as a literal signature", async () => {
    clearPricingCacheForTests();
    const item = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "pong", annotations: [] }] };
    const first = responsesRecorder(200, JSON.stringify(responseObject([item])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: first.fetch });
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);

    const payloads: Array<Record<string, unknown>> = [];
    const second = responsesRecorder();
    const context: Context = { messages: [{ role: "user", content: "ping", timestamp: 1 }, result] };
    await runResponses(responsesModel(), context, {
      apiKey: "k",
      fetch: second.fetch,
      onPayload: async (payload) => {
        payloads.push(payload as Record<string, unknown>);
        return payload;
      },
    });
    const input = payloads[0]?.input as Array<Record<string, unknown>>;
    const replayed = input.find((entry) => entry.type === "message" && entry.role === "assistant");
    expect(replayed?.id).not.toBe('{"v":1}');
    expect(typeof replayed?.id).toBe("string");
    expect(replayed?.id).toBeTruthy();
  });

  it("reads one JSON tool-call response through the stream: false path", async () => {
    clearPricingCacheForTests();
    const done = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"a.md"}', status: "completed" };
    const rec = responsesRecorder(200, JSON.stringify(responseObject([done])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a.md" } }));
  });

  it("keeps a valid text item when a JSON response carries a malformed null item (#587 review M3)", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, JSON.stringify(responseObject([null, textItem("still readable")])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "still readable" })]);
  });

  it("reads decoded-object tool arguments in a JSON response, as the completions path does (#587 review M3)", async () => {
    clearPricingCacheForTests();
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: { path: "a.md" }, status: "completed" };
    const rec = responsesRecorder(200, JSON.stringify(responseObject([call])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "a.md" } }));
  });

  it("accepts a status word pi-ai does not know in a JSON response (#587 review M3)", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, JSON.stringify({ ...responseObject([textItem("pong")]), status: "succeeded" }));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);
  });

  it("reads a BOM-prefixed JSON response (#587 review m3)", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, `\uFEFF${JSON.stringify(responseObject([textItem("pong")]))}`);
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);
  });

  it("fails a queued JSON response as unfinished, not as an empty answer (#625 review)", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, JSON.stringify({ ...responseObject([]), status: "queued" }));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toContain("before the response was finished (status queued)");
  });

  it("shows the cancelled message for a cancelled JSON response (#625 review)", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, JSON.stringify({ ...responseObject([textItem("partial")]), status: "cancelled" }));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toContain("cancelled the response");
  });

  it("keeps the gateway error text of a failed response with null output (#625 review)", async () => {
    clearPricingCacheForTests();
    const body = { id: "resp_1", object: "response", status: "failed", output: null, error: { code: "server_error", message: "model overloaded" } };
    const rec = responsesRecorder(200, JSON.stringify(body));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toContain("model overloaded");
  });

  it("accepts a good JSON answer with no object field (#625 review)", async () => {
    clearPricingCacheForTests();
    const { object: _object, ...noObject } = responseObject([textItem("pong")]);
    const rec = responsesRecorder(200, JSON.stringify(noObject));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "pong" })]);
  });

  it("survives an object-shaped content part and keeps the valid item after it (#625 review)", async () => {
    clearPricingCacheForTests();
    const bad = { type: "message", id: "msg_bad", role: "assistant", status: "completed", content: { bogus: true } };
    const rec = responsesRecorder(200, JSON.stringify(responseObject([bad, textItem("still readable")])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "still readable" }));
  });

  it("defaults missing tool arguments to {} and derives the item id from call_id (#625 review)", async () => {
    clearPricingCacheForTests();
    const call = { type: "function_call", call_id: "call_9", name: "read", status: "completed" };
    const rec = responsesRecorder(200, JSON.stringify(responseObject([call])));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", id: "call_9|fc_call_9", arguments: {} }));
  });

  it("fails the turn on a 200 JSON response with no output, not as an empty answer", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, JSON.stringify({ id: "resp_1", object: "response", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toContain("without a response output");
  });

  it("fails the turn on a 200 JSON error body, not as an empty answer", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(200, JSON.stringify({ error: { message: "quota exceeded" } }));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toContain("quota exceeded");
  });

  it("sends no reasoning field for the Default choice, and the effort for a level (#587 witness)", async () => {
    clearPricingCacheForTests();
    const payloads: Array<Record<string, unknown>> = [];
    const capture = async (payload: unknown) => {
      payloads.push(payload as Record<string, unknown>);
      return payload;
    };
    const rec = responsesRecorder();
    // The Default choice runs the agent loop at `off`, which sends no reasoning
    // option at all; the model's map (off: null) is what keeps the library from
    // inventing an effort for it.
    await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch, onPayload: capture });
    expect(payloads[0]).not.toHaveProperty("reasoning");
    expect(payloads[0]).not.toHaveProperty("include");

    const withSystem: Context = { systemPrompt: "You are helpful.", messages: [{ role: "user", content: "ping", timestamp: 1 }] };
    await runResponses(responsesModel(), withSystem, { apiKey: "k", fetch: rec.fetch, reasoning: "high", onPayload: capture });
    expect(payloads[1]?.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(payloads[1]?.include).toEqual(["reasoning.encrypted_content"]);
    // The system role is used, not developer: unknown gateways accept system (S6).
    expect((payloads[1]?.input as Array<{ role: string }>)[0]?.role).toBe("system");
  });

  it("replays function_call_output and encrypted reasoning on the follow-up turn", async () => {
    clearPricingCacheForTests();
    const payloads: Array<Record<string, unknown>> = [];
    const rec = responsesRecorder();
    const reasoningSignature = JSON.stringify({ type: "reasoning", id: "rs_1", encrypted_content: "enc-1", summary: [] });
    const context: Context = {
      messages: [
        { role: "user", content: "read a.md", timestamp: 1 },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", thinkingSignature: reasoningSignature },
            { type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a.md" } },
          ],
          api: "openai-responses",
          provider: "openai-compatible",
          model: "muse-ember-1.1",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: 2,
        },
        { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "hi" }], isError: false, timestamp: 3 },
      ],
    };
    await runResponses(responsesModel(), context, {
      apiKey: "k",
      fetch: rec.fetch,
      reasoning: "high",
      onPayload: async (payload) => {
        payloads.push(payload as Record<string, unknown>);
        return payload;
      },
    });
    const input = payloads[0]?.input as Array<Record<string, unknown>>;
    expect(input.some((item) => item.type === "function_call_output" && item.call_id === "call_1")).toBe(true);
    expect(input.some((item) => item.type === "reasoning" && item.id === "rs_1")).toBe(true);
  });

  it("surfaces a gateway error with its detail", async () => {
    clearPricingCacheForTests();
    const rec = responsesRecorder(400, JSON.stringify({ error: { message: "model not found" } }));
    const { result } = await runResponses(responsesModel(), ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("model not found");
  });

  it("does not send reasoning written by the other API when a session switches format (#587 sessions)", async () => {
    clearPricingCacheForTests();
    const payloads: Array<Record<string, unknown>> = [];
    const rec = responsesRecorder();
    const context: Context = {
      messages: [
        { role: "user", content: "read a.md", timestamp: 1 },
        {
          role: "assistant",
          // A Chat Completions turn: reasoning_content era signature, not a Responses item.
          content: [
            { type: "thinking", thinking: "completions thought", thinkingSignature: "completions-signature" },
            { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.md" } },
          ],
          api: "openai-completions",
          provider: "openai-compatible",
          model: "muse-ember-1.1",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: 2,
        },
        { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "hi" }], isError: false, timestamp: 3 },
      ],
    };
    await runResponses(responsesModel(), context, {
      apiKey: "k",
      fetch: rec.fetch,
      reasoning: "high",
      onPayload: async (payload) => {
        payloads.push(payload as Record<string, unknown>);
        return payload;
      },
    });
    const input = payloads[0]?.input as Array<Record<string, unknown>>;
    expect(input.some((item) => item.type === "reasoning")).toBe(false);
    expect(JSON.stringify(input)).not.toContain("completions thought");
    expect(input.some((item) => item.type === "function_call_output")).toBe(true);
  });

  it("treats a zero-price Responses gateway as price-unknown, never $0 (#625 review)", () => {
    clearPricingCacheForTests();
    expect(isPriceUnknown(responsesModel())).toBe(true);
    const ollama = buildModel({
      provider: "ollama",
      modelId: "llama3.1",
      privacy,
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "https://llm.example/v1",
      openaiCompatibleApiFormat: "chat-completions",
    });
    expect(isPriceUnknown(ollama)).toBe(false);
  });
});

describe("Responses cost on an OpenRouter host (#587 S8)", () => {
  const priced = {
    id: "vendor/priced",
    n: "Priced",
    c: 128_000,
    m: 16_384,
    pi: 1,
    po: 2,
    pr: 0.5,
    pw: 0,
    t: 1 as const,
    re: 1 as const,
    tlm: null,
    im: 1 as const,
  };
  // Catalog estimate: input 10 x $1 + output 5 x $2 + cacheRead 2 x $0.5, per 1M tokens.
  const ESTIMATE = 21e-6;

  function openRouterModel() {
    seedPricingCacheForTests({ "vendor/priced": priced } as Parameters<typeof seedPricingCacheForTests>[0]);
    return responsesModel({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1" });
  }

  function failedSse(usageExtra: Record<string, unknown>): string {
    const failed = { ...responseObject([textItem("partial")], usageExtra, "failed"), error: { code: "server_error", message: "upstream failed" } };
    return responsesSse([
      { type: "response.created", response: { ...responseObject([]), status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...textItem(""), content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" },
      { type: "response.output_item.done", output_index: 0, item: textItem("partial") },
      { type: "response.failed", response: failed },
    ]);
  }

  it("records OpenRouter's billed cost, not the catalog estimate", async () => {
    const rec = responsesRecorder(200, textSse("pong", { cost: 0.001, is_byok: false, cost_details: null }));
    const { events, result } = await runResponses(openRouterModel(), ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.total).toBeCloseTo(0.001, 12);
    expect(result.usage.cost.totalFromProvider).toBe(true);
    // The billed cost is already on the `done` event consumers see live, not only on the final result.
    const done = events.find((event) => event.type === "done");
    expect(done?.type === "done" ? done.message.usage.cost.total : undefined).toBeCloseTo(0.001, 12);
  });

  it("adds the upstream cost for a BYOK answer", async () => {
    const rec = responsesRecorder(
      200,
      textSse("pong", {
        cost: 0.001,
        is_byok: true,
        cost_details: { upstream_inference_cost: 0.002, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 },
      }),
    );
    const { result } = await runResponses(openRouterModel(), ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.total).toBeCloseTo(0.003, 12);
    expect(result.usage.cost.totalFromProvider).toBe(true);
  });

  it("keeps the catalog estimate when the answer carries no billed cost", async () => {
    const rec = responsesRecorder();
    const { result } = await runResponses(openRouterModel(), ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.total).toBeCloseTo(ESTIMATE, 12);
    expect(result.usage.cost.totalFromProvider).not.toBe(true);
  });

  it("keeps the catalog estimate on a non-OpenRouter host even when a cost field is present", async () => {
    seedPricingCacheForTests({ "vendor/priced": priced } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = responsesModel({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://llm.example/v1" });
    const rec = responsesRecorder(200, textSse("pong", { cost: 0.001, is_byok: false, cost_details: null }));
    const { result } = await runResponses(m, ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.total).toBeCloseTo(ESTIMATE, 12);
    expect(result.usage.cost.totalFromProvider).not.toBe(true);
  });

  it("keeps the catalog estimate on look-alike hosts that merely contain the name (#625 review)", async () => {
    for (const baseUrl of ["https://openrouter.ai.evil.example/v1", "https://gw.example/openrouter.ai/v1"]) {
      seedPricingCacheForTests({ "vendor/priced": priced } as Parameters<typeof seedPricingCacheForTests>[0]);
      const m = responsesModel({ modelId: "vendor/priced", openaiCompatibleBaseUrl: baseUrl });
      const rec = responsesRecorder(200, textSse("pong", { cost: 0.001, is_byok: false, cost_details: null }));
      const { result } = await runResponses(m, ping, { apiKey: "k", fetch: rec.fetch });
      expect(result.usage.cost.total).toBeCloseTo(ESTIMATE, 12);
      expect(result.usage.cost.totalFromProvider).not.toBe(true);
    }
    clearPricingCacheForTests();
  });

  it("keeps one JSON answer's billed cost too", async () => {
    const rec = responsesRecorder(200, JSON.stringify(responseObject([textItem("pong")], { cost: 0.001, is_byok: false, cost_details: null })));
    const { result } = await runResponses(openRouterModel(), ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.total).toBeCloseTo(0.001, 12);
    expect(result.usage.cost.totalFromProvider).toBe(true);
  });

  it("keeps token usage on a billed failed Responses turn", async () => {
    const rec = responsesRecorder(
      200,
      failedSse({
        input_tokens: 1000,
        output_tokens: 200,
        total_tokens: 1200,
        input_tokens_details: { cached_tokens: 0 },
        cost: 0.01,
        is_byok: false,
        cost_details: null,
      }),
    );
    const { result } = await runResponses(openRouterModel(), ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.total).toBeCloseTo(0.01, 12);
    expect(result.usage.cost.totalFromProvider).toBe(true);
    expect(result.usage).toMatchObject({ input: 1000, output: 200, totalTokens: 1200 });
  });

  it("puts billed cost on the error event before a live consumer reads it", async () => {
    const rec = responsesRecorder(200, failedSse({ cost: 0.01, is_byok: false, cost_details: null }));
    const stream = obsidianOpenAIResponsesApi().streamSimple(openRouterModel(), normalizeContext(ping), { apiKey: "k", fetch: rec.fetch });
    // `result()` resolves inside `push(error)`, before any post-loop apply: a one-tick `.then` snapshot reads cost at event time.
    const costAtErrorPromise = stream.result().then((message) => ({
      total: message.usage.cost.total,
      totalFromProvider: message.usage.cost.totalFromProvider,
    }));
    const result = await stream.result();
    const costAtError = await costAtErrorPromise;
    clearPricingCacheForTests();
    expect(result.usage.cost.total).toBeCloseTo(0.01, 12);
    expect(costAtError?.totalFromProvider).toBe(true);
    expect(costAtError?.total).toBeCloseTo(0.01, 12);
  });

  it("does not trust reported $0 cost on a completions path look-alike host", async () => {
    seedPricingCacheForTests({ "vendor/priced": priced } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = model({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://gw.example/openrouter.ai/v1" });
    const rec = recorder(
      200,
      sse(
        chunk({ content: "pong" }),
        chunk({}, "stop", { usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0, is_byok: false, cost_details: null } }),
      ),
    );
    const { result } = await run(m, ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.totalFromProvider).not.toBe(true);
    expect(result.usage.cost.total).toBeCloseTo(0.0012, 12);
  });

  it("does not trust reported $0 cost on a completions suffix look-alike host", async () => {
    seedPricingCacheForTests({ "vendor/priced": priced } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = model({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://openrouter.ai.evil.example/v1" });
    const rec = recorder(
      200,
      sse(
        chunk({ content: "pong" }),
        chunk({}, "stop", { usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0, is_byok: false, cost_details: null } }),
      ),
    );
    const { result } = await run(m, ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.totalFromProvider).not.toBe(true);
    expect(result.usage.cost.total).toBeCloseTo(0.0012, 12);
  });

  it("keeps the billed cost on the exact OpenRouter host over completions", async () => {
    seedPricingCacheForTests({ "vendor/priced": priced } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = model({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1" });
    const rec = recorder(
      200,
      sse(
        chunk({ content: "pong" }),
        chunk({}, "stop", { usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0.001, is_byok: false, cost_details: null } }),
      ),
    );
    const { result } = await run(m, ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();
    expect(result.usage.cost.totalFromProvider).toBe(true);
    expect(result.usage.cost.total).toBeCloseTo(0.001, 12);
  });
});

describe("a failed Responses turn records its token usage", () => {
  function failedSse(usageExtra: Record<string, unknown>): string {
    const failed = { ...responseObject([textItem("partial")], usageExtra, "failed"), error: { code: "server_error", message: "upstream failed" } };
    return responsesSse([
      { type: "response.created", response: { ...responseObject([]), status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...textItem(""), content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" },
      { type: "response.output_item.done", output_index: 0, item: textItem("partial") },
      { type: "response.failed", response: failed },
    ]);
  }

  const FAILED_USAGE = {
    input_tokens: 1000,
    output_tokens: 200,
    total_tokens: 1200,
    input_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
    output_tokens_details: { reasoning_tokens: 50 },
  };

  it("on an OpenRouter host with no reported cost, a failed turn keeps the catalog cost", async () => {
    seedPricingCacheForTests({
      "vendor/priced": { id: "vendor/priced", n: "Priced", c: 128_000, m: 16_384, pi: 1, po: 2, pr: 0.5, pw: 0, t: 1 as const, re: 1 as const, tlm: null, im: 1 as const },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = responsesModel({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1" });
    const rec = responsesRecorder(200, failedSse({ ...FAILED_USAGE, cost: null }));
    const { result } = await runResponses(m, ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();

    // input 700 x $1 + output 200 x $2 + cacheRead 200 x $0.5, per 1M tokens.
    expect(result.usage.cost.total).toBeCloseTo(0.0012, 9);
  });

  it("off an OpenRouter host, a completed turn keeps the library's service-tier price", async () => {
    seedPricingCacheForTests({
      "vendor/priced": { id: "vendor/priced", n: "Priced", c: 128_000, m: 16_384, pi: 1, po: 2, pr: 0.5, pw: 0, t: 1 as const, re: 1 as const, tlm: null, im: 1 as const },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = responsesModel({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://llm.example/v1" });
    const priority = responsesRecorder(200, textSse("pong").replaceAll('"object":"response"', '"object":"response","service_tier":"priority"'));
    const plain = responsesRecorder(200, textSse("pong"));
    const fast = await runResponses(m, ping, { apiKey: "k", fetch: priority.fetch });
    const slow = await runResponses(m, ping, { apiKey: "k", fetch: plain.fetch });
    clearPricingCacheForTests();

    expect(fast.result.usage.cost.total).toBeGreaterThan(slow.result.usage.cost.total * 1.5);
  });

  it("a failed turn counts a negative reported token count as 0", async () => {
    const m = responsesModel({ openaiCompatibleBaseUrl: "https://llm.example/v1" });
    const rec = responsesRecorder(200, failedSse({ ...FAILED_USAGE, output_tokens: -200 }));
    const { result } = await runResponses(m, ping, { apiKey: "k", fetch: rec.fetch });
    expect(result.usage.output).toBe(0);
  });

  it("off an OpenRouter host, a failed turn keeps its tokens and the catalog cost", async () => {
    seedPricingCacheForTests({
      "vendor/priced": { id: "vendor/priced", n: "Priced", c: 128_000, m: 16_384, pi: 1, po: 2, pr: 0.5, pw: 0, t: 1 as const, re: 1 as const, tlm: null, im: 1 as const },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = responsesModel({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://llm.example/v1" });
    const rec = responsesRecorder(200, failedSse({ ...FAILED_USAGE }));
    const { result } = await runResponses(m, ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();

    expect(result.stopReason).toBe("error");
    expect(result.usage).toMatchObject({ input: 700, output: 200, cacheRead: 200, cacheWrite: 100, reasoning: 50, totalTokens: 1200 });
    // No reported cost is trusted off the exact OpenRouter host: the catalog
    // estimate for these tokens is 700 x $1 + 200 x $2 + 200 x $0.5 per 1M.
    expect(result.usage.cost.totalFromProvider).not.toBe(true);
    expect(result.usage.cost.total).toBeCloseTo(0.0012, 12);
  });

  it("on an OpenRouter host, a billed failed turn keeps its tokens and billed cost", async () => {
    seedPricingCacheForTests({
      "vendor/priced": { id: "vendor/priced", n: "Priced", c: 128_000, m: 16_384, pi: 1, po: 2, pr: 0.5, pw: 0, t: 1 as const, re: 1 as const, tlm: null, im: 1 as const },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    const m = responsesModel({ modelId: "vendor/priced", openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1" });
    const rec = responsesRecorder(200, failedSse({ ...FAILED_USAGE, cost: 0.01, is_byok: false, cost_details: null }));
    const { result } = await runResponses(m, ping, { apiKey: "k", fetch: rec.fetch });
    clearPricingCacheForTests();

    expect(result.stopReason).toBe("error");
    expect(result.usage).toMatchObject({ input: 700, output: 200, cacheRead: 200, cacheWrite: 100, reasoning: 50, totalTokens: 1200 });
    expect(result.usage.cost.total).toBeCloseTo(0.01, 12);
    expect(result.usage.cost.totalFromProvider).toBe(true);
  });
});
