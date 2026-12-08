import { describe, expect, it } from "vitest";
import { normalizeContext, type Context, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { buildModel, type ModelConfig } from "../../../src/llm/models";
import { createModelFetch, obsidianOpenAICompletionsApi } from "../../../src/llm/openai-compatible-request";
import type { WebFetcher, WebHttpRequest } from "../../../src/tools/web-fetch";

const privacy = { denyDataCollection: true, requireZDR: true, allowFallbacks: false };

function model(overrides: Partial<ModelConfig> = {}) {
  return buildModel({
    provider: "openai-compatible",
    modelId: "gemini-3.1-flash-lite",
    privacy,
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "https://llm.example/api",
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
    expect(result.errorMessage).toContain('Base URL "llm.example/api" is not a valid http(s) URL');
    expect(result.errorMessage).toContain("Settings");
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
