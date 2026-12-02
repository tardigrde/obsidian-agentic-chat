import { describe, expect, it } from "vitest";
import { withFakeClock } from "./support/fake-clock";
import { normalizeContext, type Context } from "@earendil-works/pi-ai";
import { buildModel } from "../src/llm/models";
import {
  createOpenAICompatibleRequester,
  streamOpenAICompatibleViaRequestUrl,
  type OpenAICompatibleRequest,
  type OpenAICompatibleRequester,
} from "../src/llm/openai-compatible-request";
import type { WebFetcher } from "../src/tools/web-fetch";

function model() {
  return buildModel({
    provider: "openai-compatible",
    modelId: "gemini-3.1-flash-lite",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "https://llm.example/api",
  });
}

function rootModel() {
  return buildModel({
    provider: "openai-compatible",
    modelId: "WARN-GLOBAL_kimi-k2.6",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "https://openwebui.example.com/",
  });
}

function openRouterModel() {
  return buildModel({
    provider: "openrouter",
    modelId: "openai/gpt-4o-mini",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "https://llm.example/api",
  });
}

async function collect(stream: ReturnType<typeof streamOpenAICompatibleViaRequestUrl>) {
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

describe("a Base URL that is not a URL (chaos A16)", () => {
  it("fails the turn with a message that names the setting, and sends nothing", async () => {
    const broken = buildModel({
      provider: "openai-compatible",
      modelId: "m",
      privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "llm.example/api",
    });
    let sent = 0;
    const requester: OpenAICompatibleRequester = async () => {
      sent += 1;
      return { status: 200, text: "{}", headers: {} };
    };
    const { result } = await collect(
      streamOpenAICompatibleViaRequestUrl(broken, normalizeContext({ messages: [] } as Context), { apiKey: "k" }, requester),
    );
    expect(result.errorMessage).toContain('Base URL "llm.example/api" is not a valid http(s) URL');
    expect(result.errorMessage).toContain("Settings");
    expect(sent).toBe(0);
  });
});

describe("streamOpenAICompatibleViaRequestUrl", () => {
  it("adapts a WebFetcher into an OpenAI-compatible requester", async () => {
    let captured: Parameters<WebFetcher>[0] | undefined;
    let capturedSignal: AbortSignal | undefined;
    const controller = new AbortController();
    const fetcher: WebFetcher = async (request, signal) => {
      captured = request;
      capturedSignal = signal;
      return {
        status: 200,
        text: "{\"ok\":true}",
        headers: { "content-type": "application/json" },
      };
    };

    const response = await createOpenAICompatibleRequester(fetcher)({
      url: "https://llm.example/api/chat/completions",
      method: "POST",
      contentType: "application/json",
      headers: { Authorization: "Bearer test-key" },
      body: "{\"model\":\"x\"}",
      signal: controller.signal,
    });

    expect(captured).toMatchObject({
      url: "https://llm.example/api/chat/completions",
      method: "POST",
      headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
      body: "{\"model\":\"x\"}",
    });
    expect(capturedSignal).toBe(controller.signal);
    expect(response.json).toEqual({ ok: true });
  });

  it("posts a non-streaming chat completion through requestUrl and emits text", async () => {
    let captured: OpenAICompatibleRequest | undefined;
    const requester: OpenAICompatibleRequester = async (request) => {
      captured = request;
      return {
        status: 200,
        text: "",
        headers: { "content-type": "application/json" },
        json: {
          id: "chatcmpl_1",
          model: "gemini-3.1-flash-lite",
          choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        },
      };
    };

    const stream = streamOpenAICompatibleViaRequestUrl(
      model(),
      normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
      { apiKey: "test-key", temperature: 0.2, maxTokens: 32 },
      requester,
    );

    const { events, result } = await collect(stream);
    expect(captured?.url).toBe("https://llm.example/api/chat/completions");
    expect(captured?.headers?.Authorization).toBe("Bearer test-key");
    expect(JSON.parse(captured?.body ?? "{}")).toMatchObject({
      model: "gemini-3.1-flash-lite",
      stream: false,
      temperature: 0.2,
      max_tokens: 32,
    });
    expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
    expect(result.content).toEqual([{ type: "text", text: "pong" }]);
    expect(result.usage.totalTokens).toBe(4);
  });

  it("posts chat completions under /api for bare OpenWebUI roots", async () => {
    let captured: OpenAICompatibleRequest | undefined;
    const requester: OpenAICompatibleRequester = async (request) => {
      captured = request;
      return {
        status: 200,
        text: "",
        json: {
          choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
        },
      };
    };

    await collect(
      streamOpenAICompatibleViaRequestUrl(
        rootModel(),
        normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
        { apiKey: "test-key" },
        requester,
      ),
    );

    expect(captured?.url).toBe("https://openwebui.example.com/api/chat/completions");
  });

  it("converts tool schemas and emits returned tool calls", async () => {
    let payload: Record<string, unknown> = {};
    const requester: OpenAICompatibleRequester = async (request) => {
      payload = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        text: "",
        json: {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_read",
                    type: "function",
                    function: { name: "read", arguments: "{\"path\":\"Welcome.md\"}" },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      };
    };
    const context: Context = {
      messages: [{ role: "user", content: "read Welcome.md", timestamp: 1 }],
      tools: [
        {
          name: "read",
          description: "Read a vault file.",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        } as unknown as NonNullable<Context["tools"]>[number],
      ],
    };

    const { events, result } = await collect(
      streamOpenAICompatibleViaRequestUrl(model(), normalizeContext(context), { apiKey: "test-key" }, requester),
    );

    expect(payload.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a vault file.",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
    ]);
    expect(events.map((event) => event.type)).toEqual(["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      { type: "toolCall", id: "call_read", name: "read", arguments: { path: "Welcome.md" } },
    ]);
  });

  // pi 1.0.0 moved the tool set into the transcript's system messages, so the
  // custom provider has to replay it rather than read `context.tools`.
  it("sends tool schemas from the transcript's system message", async () => {
    let payload: Record<string, unknown> | undefined;
    const requester: OpenAICompatibleRequester = async (request) => {
      payload = JSON.parse(request.body ?? "{}");
      return {
        status: 200,
        text: "",
        json: { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
      };
    };

    await collect(
      streamOpenAICompatibleViaRequestUrl(
        model(),
        normalizeContext({
          systemPrompt: "You are a vault assistant.",
          messages: [{ role: "user", content: "read Welcome.md", timestamp: 1 }],
          tools: [
            {
              name: "read",
              description: "Read a vault file.",
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            } as unknown as NonNullable<Context["tools"]>[number],
          ],
        } as Context),
        { apiKey: "test-key" },
        requester,
      ),
    );

    expect(payload?.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a vault file.",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
    ]);
    const messages = payload?.messages as Array<{ role: string; content: unknown }>;
    const systemMessages = messages.filter((message) => message.role === "system");
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toContain("You are a vault assistant.");
  });

  it.each([
    ["[1,2]", [1, 2]],
    ['"x"', "x"],
  ])("preserves non-object tool arguments instead of coercing them: %s", async (rawArguments, expected) => {
    const requester: OpenAICompatibleRequester = async () => ({
      status: 200,
      text: "",
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [{ id: "call_1", function: { name: "read", arguments: rawArguments } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    });

    const { result } = await collect(
      streamOpenAICompatibleViaRequestUrl(model(), normalizeContext({ messages: [] }), { apiKey: "k" }, requester),
    );

    expect((result.content[0] as { arguments: unknown }).arguments).toEqual(expected);
  });

  it("parses a JSON string of tool-call arguments", async () => {
    const requester: OpenAICompatibleRequester = async () => ({
      status: 200,
      text: "",
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [{ id: "call_1", function: { name: "read", arguments: '{"path":"Welcome.md"}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    });

    const { result } = await collect(
      streamOpenAICompatibleViaRequestUrl(model(), normalizeContext({ messages: [] }), { apiKey: "k" }, requester),
    );

    expect((result.content[0] as { arguments: unknown }).arguments).toEqual({ path: "Welcome.md" });
  });

  it("suppresses provider-returned reasoning content when reasoning is off", async () => {
    const requester: OpenAICompatibleRequester = async () => ({
      status: 200,
      text: "",
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              reasoning_content: "hidden chain",
              content: "visible answer",
            },
            finish_reason: "stop",
          },
        ],
      },
    });

    const { events, result } = await collect(
      streamOpenAICompatibleViaRequestUrl(
        model(),
        normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
        { apiKey: "test-key" },
        requester,
      ),
    );

    expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
    expect(result.content).toEqual([{ type: "text", text: "visible answer" }]);
  });

  it("emits provider-returned reasoning content when reasoning is explicitly enabled", async () => {
    const requester: OpenAICompatibleRequester = async () => ({
      status: 200,
      text: "",
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              reasoning_content: "visible reasoning",
              content: "visible answer",
            },
            finish_reason: "stop",
          },
        ],
      },
    });

    const { events, result } = await collect(
      streamOpenAICompatibleViaRequestUrl(
        model(),
        normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
        { apiKey: "test-key", reasoning: "low" },
        requester,
      ),
    );

    expect(events.map((event) => event.type)).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_end",
      "done",
    ]);
    expect(result.content).toEqual([
      { type: "thinking", thinking: "visible reasoning", thinkingSignature: "reasoning_content" },
      { type: "text", text: "visible answer" },
    ]);
  });

  it("keeps a tools field on follow-up turns with tool history", async () => {
    let payload: Record<string, unknown> = {};
    const requester: OpenAICompatibleRequester = async (request) => {
      payload = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        text: "",
        json: {
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        },
      };
    };

    await collect(
      streamOpenAICompatibleViaRequestUrl(
        model(),
        normalizeContext({
          messages: [
            { role: "user", content: "read Welcome.md", timestamp: 1 },
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "call_read",
                  name: "read",
                  arguments: { path: "Welcome.md" },
                },
              ],
              api: "openai-completions",
              provider: "openai-compatible",
              model: "gemini-3.1-flash-lite",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "toolUse",
              timestamp: 2,
            },
            {
              role: "toolResult",
              toolCallId: "call_read",
              toolName: "read",
              content: [{ type: "text", text: "# Welcome" }],
              isError: false,
              timestamp: 3,
            },
          ],
        } as Context),
        { apiKey: "test-key" },
        requester,
      ),
    );

    expect(payload.tools).toEqual([]);
    // pi-ai 1.5.1 added requiresNonNullAssistantContent; we keep null content
    // on tool-call-only assistant turns, as before.
    const messages = payload.messages as Array<Record<string, unknown>>;
    const assistant = messages.find((message) => message.role === "assistant");
    expect(assistant?.content).toBeNull();
    expect(assistant?.tool_calls).toHaveLength(1);
  });

  it("preserves OpenRouter privacy routing when using the requestUrl fallback", async () => {
    let payload: Record<string, unknown> = {};
    const requester: OpenAICompatibleRequester = async (request) => {
      payload = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        text: "",
        json: {
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        },
      };
    };

    await collect(
      streamOpenAICompatibleViaRequestUrl(
        openRouterModel(),
        normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
        { apiKey: "test-key" },
        requester,
      ),
    );

    expect(payload.provider).toEqual({
      allow_fallbacks: false,
      data_collection: "deny",
      zdr: true,
    });
  });

  it("surfaces non-2xx responses as stream errors", async () => {
    const requester: OpenAICompatibleRequester = async () => ({
      status: 401,
      text: "{\"error\":{\"message\":\"Unauthorized\"}}",
      json: { error: { message: "Unauthorized" } },
    });

    const { events, result } = await collect(
      streamOpenAICompatibleViaRequestUrl(
        model(),
        normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
        { apiKey: "bad-key" },
        requester,
      ),
    );

    expect(events.map((event) => event.type)).toEqual(["error"]);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("status 401");
    expect(result.errorMessage).toContain("Unauthorized");
  });

  it("retries transient OpenAI-compatible gateway errors", async () => {
    let attempts = 0;
    const requester: OpenAICompatibleRequester = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          status: 400,
          text: "{\"detail\":\"Open WebUI: Server Connection Error\"}",
          json: { detail: "Open WebUI: Server Connection Error" },
        };
      }
      return {
        status: 200,
        text: "",
        json: {
          choices: [{ message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
        },
      };
    };

    const {
      value: { events, result },
    } = await withFakeClock(() =>
      collect(
        streamOpenAICompatibleViaRequestUrl(
          model(),
          normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
          { apiKey: "test-key", maxRetries: 1 },
          requester,
        ),
      ),
    );

    expect(attempts).toBe(2);
    expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
  });

  it("retries 503 twice with backoff+jitter and succeeds", async () => {
    let attempts = 0;
    const requester: OpenAICompatibleRequester = async () => {
      attempts += 1;
      if (attempts <= 2) {
        return { status: 503, text: "Service Unavailable", headers: {}, json: { error: { message: "Service Unavailable" } } };
      }
      return {
        status: 200,
        text: "",
        json: { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
      };
    };
    const {
      value: { result },
    } = await withFakeClock(() =>
      collect(
        streamOpenAICompatibleViaRequestUrl(model(), normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }), { apiKey: "test-key", maxRetries: 2 }, requester),
      ),
    );
    expect(attempts).toBe(3);
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
  });

  it("honors Retry-After for 429 and waits at least 2s", async () => {
    let attempts = 0;
    const requester: OpenAICompatibleRequester = async () => {
      attempts += 1;
      if (attempts === 1) {
        return { status: 429, text: "Too Many Requests", headers: { "retry-after": "2" }, json: { error: { message: "Too Many Requests" } } };
      }
      return { status: 200, text: "", json: { choices: [{ message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }] } };
    };
    const {
      value: { result },
      waitedMs,
    } = await withFakeClock(() =>
      collect(
        streamOpenAICompatibleViaRequestUrl(model(), normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }), { apiKey: "test-key", maxRetries: 1 }, requester),
      ),
    );
    expect(attempts).toBe(2);
    expect(waitedMs).toBeGreaterThanOrEqual(2000);
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
  });

  it("does not retry 401 permanent errors", async () => {
    let attempts = 0;
    const requester: OpenAICompatibleRequester = async () => {
      attempts += 1;
      return { status: 401, text: '{"error":{"message":"Unauthorized"}}', headers: {}, json: { error: { message: "Unauthorized" } } };
    };
    const { events, result } = await collect(
      streamOpenAICompatibleViaRequestUrl(model(), normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }), { apiKey: "bad-key", maxRetries: 2 }, requester),
    );
    expect(attempts).toBe(1);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "error" })]));
    expect(result.stopReason).toBe("error");
  });

  it("finishes as aborted when the signal fires before requestUrl returns", async () => {
    let resolveRequest: ((response: Awaited<ReturnType<OpenAICompatibleRequester>>) => void) | undefined;
    const requester: OpenAICompatibleRequester = () =>
      new Promise((resolve) => {
        resolveRequest = resolve;
      });
    const controller = new AbortController();
    const pending = collect(
      streamOpenAICompatibleViaRequestUrl(
        model(),
        normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
        { apiKey: "test-key", signal: controller.signal },
        requester,
      ),
    );

    controller.abort();
    const { events, result } = await pending;
    resolveRequest?.({
      status: 200,
      text: "",
      json: {
        choices: [{ message: { role: "assistant", content: "late" }, finish_reason: "stop" }],
      },
    });

    expect(events.map((event) => event.type)).toEqual(["error"]);
    expect(result.stopReason).toBe("aborted");
    expect(result.content).toEqual([]);
  });
});
