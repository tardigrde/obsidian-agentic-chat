import { describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { DEFAULT_SETTINGS, DEFAULT_TEMPERATURE, type AgenticChatSettings } from "../../../src/settings-schema";
import { buildModel, type AgentModel } from "../../../src/llm/models";
import { AgentStreamRuntime, type StreamSimpleFn } from "../../../src/agent/stream-runtime";
import type { WebFetcher, WebHttpRequest } from "../../../src/tools/web-fetch";
import { withFakeClock } from "../../support/fake-clock";

const proxied = vi.hoisted(() => ({ requests: [] as WebHttpRequest[] }));
vi.mock("../../../src/mcp/fetcher", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/mcp/fetcher")>()),
  // The proxy fetcher records the request and answers like a gateway.
  createProxiedFetcher: (): WebFetcher => async (request) => {
    proxied.requests.push(request);
    if (request.url.endsWith("/responses")) {
      const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
      const response = {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: "m",
        output: [item],
        usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      };
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ];
      return {
        status: 200,
        text: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        headers: { "content-type": "text/event-stream" },
      };
    }
    const done = { id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
    return { status: 200, text: `data: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`, headers: { "content-type": "text/event-stream" } };
  },
}));

type CapturedCall = {
  model: Model<Api>;
  context: TranscriptContext;
  options?: SimpleStreamOptions;
};

function settings(overrides: Partial<AgenticChatSettings> = {}): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    // The gateway of openAICompatibleModel(): a key is only given to its own server.
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiKey: "test-key",
    ...overrides,
  };
}

function openRouterModel(): AgentModel {
  return buildModel({
    provider: "openrouter",
    modelId: "openai/gpt-4o-mini",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: "chat-completions",
  });
}

function openAICompatibleModel(): AgentModel {
  return buildModel({
    provider: "openai-compatible",
    modelId: "local/model",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: "chat-completions",
  });
}

function stream() {
  return createAssistantMessageEventStream();
}

describe("AgentStreamRuntime", () => {
  it("sends the eval temperature only in the e2e build", () => {
    const target = globalThis as unknown as Record<string, unknown>;
    const sentTemperature = (e2eBuild: boolean, override: unknown) => {
      target.__AGENTIC_CHAT_ENABLE_E2E_STREAM__ = e2eBuild;
      target.__AGENTIC_CHAT_EVAL_TEMPERATURE__ = override;
      const sent: (number | undefined)[] = [];
      const streamSimpleFn: StreamSimpleFn = (_model, _context, options) => {
        sent.push(options?.temperature);
        return stream();
      };
      const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
      void runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), {});
      return sent[0];
    };
    vi.stubGlobal("window", globalThis);
    try {
      expect(sentTemperature(true, 0)).toBe(0);
      expect(sentTemperature(false, 0)).toBe(DEFAULT_TEMPERATURE);
      for (const bad of [undefined, "0", Number.NaN]) {
        expect(sentTemperature(true, bad), String(bad)).toBe(DEFAULT_TEMPERATURE);
      }
    } finally {
      delete target.__AGENTIC_CHAT_ENABLE_E2E_STREAM__;
      delete target.__AGENTIC_CHAT_EVAL_TEMPERATURE__;
      vi.unstubAllGlobals();
    }
  });

  it("forwards the first content before the model stream ends", async () => {
    const inner = stream();
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn: () => inner });
    const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), {});

    inner.push({ type: "text_delta", contentIndex: 0, delta: "Hel" } as never);

    const first = await Promise.race([
      outer[Symbol.asyncIterator]().next(),
      new Promise<"nothing">((resolve) => setTimeout(() => resolve("nothing"), 200)),
    ]);
    expect(first).toMatchObject({ value: { type: "text_delta", delta: "Hel" } });
    inner.end({ role: "assistant", content: [], stopReason: "stop" } as never);
  });

  // A gateway that fails with a retryable 503; `textFirst` sends visible text before the failure.
  async function attemptsFor(textFirst: boolean): Promise<{ calls: number; text: string }> {
    let calls = 0;
    const streamSimpleFn: StreamSimpleFn = () => {
      calls += 1;
      const inner = stream();
      queueMicrotask(() => {
        if (textFirst) inner.push({ type: "text_delta", contentIndex: 0, delta: "Half an ans" } as never);
        inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage: "503: Service Unavailable" } as never);
      });
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const { value: text } = await withFakeClock(async () => {
      let seen = "";
      const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k", maxRetries: 2 });
      for await (const event of outer) if (event.type === "text_delta") seen += event.delta;
      return seen;
    });
    return { calls, text };
  }

  it("retries a 503 that comes before any text, but never after visible text (no duplicate text, no second bill)", async () => {
    expect((await attemptsFor(false)).calls).toBe(4);
    const afterText = await attemptsFor(true);
    expect(afterText.calls).toBe(1);
    expect(afterText.text).toBe("Half an ans");
  });

  /** Every attempt fails with this error; the waits are measured on a fake clock. */
  async function failing(errorMessage: string, options: { headers?: Record<string, string>; stopAfterMs?: number } = {}) {
    const startedAt: number[] = [];
    const stop = new AbortController();
    const streamSimpleFn: StreamSimpleFn = (model, _context, streamOptions) => {
      startedAt.push(Date.now());
      const inner = stream();
      void Promise.resolve(options.headers && streamOptions?.onResponse?.({ status: 503, headers: options.headers }, model)).then(() =>
        inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage } as never));
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const { value: last } = await withFakeClock(async () => {
      if (options.stopAfterMs) setTimeout(() => stop.abort(), options.stopAfterMs);
      const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k", signal: stop.signal });
      for await (const _event of outer) void _event;
      return await outer.result();
    });
    const waits = startedAt.slice(1).map((at, index) => (at - (startedAt[index] ?? 0)) / 1000);
    return { waits, last };
  }

  it("waits about 2, 5 and 10 s while the provider is busy", async () => {
    const busy = [
      "503: Service Unavailable",
      "429: Too Many Requests",
      "This model is currently experiencing high demand. Please use Provisioned Throughput.",
      "The engine is overloaded",
      "No capacity left for this model",
    ];
    for (const error of busy) {
      const { waits } = await failing(error);
      expect(waits, error).toHaveLength(3);
      for (const [index, wanted] of [2, 5, 10].entries()) {
        expect(waits[index], error).toBeGreaterThanOrEqual(wanted * 0.75);
        expect(waits[index], error).toBeLessThanOrEqual(wanted * 1.25);
      }
    }
  });

  it.each(["Connection error.: fetch failed", "500: Internal Server Error", "429: You exceeded your current quota (insufficient_quota)"])(
    "keeps the two short waits for another error: %s",
    async (error) => {
      const { waits } = await failing(error);
      expect(waits).toHaveLength(2);
      expect(waits[0]).toBeLessThanOrEqual(0.625);
      expect(waits[1]).toBeLessThanOrEqual(1.25);
    },
  );

  it.each([["1", 1], ["30", 30]])("waits as long as the busy provider's Retry-After says: %s s", async (header, seconds) => {
    expect((await failing("503: Service Unavailable", { headers: { "retry-after": header } })).waits).toEqual([seconds, seconds, seconds]);
  });

  it("ends a long wait when the user presses Stop", async () => {
    const { waits, last } = await failing("503: Service Unavailable", { stopAfterMs: 500 });
    expect(waits).toEqual([]);
    expect(last.stopReason).toBe("aborted");
  });

  it("says it is retrying, with the attempt and the reason, and clears that when the answer starts", async () => {
    let calls = 0;
    const streamSimpleFn: StreamSimpleFn = () => {
      calls += 1;
      const inner = stream();
      queueMicrotask(() => {
        if (calls < 3) {
          inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage: "503: Service Unavailable" } as never);
          return;
        }
        inner.push({ type: "text_delta", contentIndex: 0, delta: "ok" } as never);
        inner.end({ role: "assistant", content: [], stopReason: "stop" } as never);
      });
      return inner;
    };
    const notices: Array<string | undefined> = [];
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn, onRetryStatus: (notice) => notices.push(notice) });
    await withFakeClock(async () => {
      const outer = await runtime.buildStreamFn({ reportRetries: true })(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k" });
      for await (const event of outer) void event;
    });
    expect(notices).toEqual(["Server error (503), retry 1 of 3", "Server error (503), retry 2 of 3", undefined]);
  });

  it("says nothing about the retries of a request that is not the chat's own turn", async () => {
    const notices: Array<string | undefined> = [];
    let calls = 0;
    const streamSimpleFn: StreamSimpleFn = () => {
      calls += 1;
      const inner = stream();
      queueMicrotask(() => inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage: "503: Service Unavailable" } as never));
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn, onRetryStatus: (notice) => notices.push(notice) });
    await withFakeClock(async () => {
      const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k", maxRetries: 2 });
      for await (const _event of outer) void _event;
    });
    expect(notices).toEqual([]);
    expect(calls).toBe(4);
  });

  // The SDK reports its own timeout as an abort. Nobody pressed Stop, so it is retried (#575 L3).
  it("retries an abort that the SDK reports for its own timeout", async () => {
    let calls = 0;
    const streamSimpleFn: StreamSimpleFn = () => {
      calls += 1;
      const inner = stream();
      queueMicrotask(() => {
        if (calls === 1) {
          inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage: "Request timed out: request was aborted." } as never);
          return;
        }
        inner.push({ type: "text_delta", contentIndex: 0, delta: "ok" } as never);
        inner.end({ role: "assistant", content: [], stopReason: "stop" } as never);
      });
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    await withFakeClock(async () => {
      const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k" });
      for await (const event of outer) void event;
    });
    expect(calls).toBe(2);
  });

  // pi's error event carries the very message `result()` returns, so cutting it early cuts what is classified.
  it("finds a refused field late in a long error body that arrives as an error event", async () => {
    const sent: unknown[] = [];
    const streamSimpleFn: StreamSimpleFn = (model, _context, options) => {
      const inner = stream();
      queueMicrotask(async () => {
        const payload = (await options?.onPayload?.({ stream_options: {} }, model)) as Record<string, unknown>;
        sent.push(payload);
        if ("stream_options" in payload) {
          const error = { role: "assistant", content: [], stopReason: "error", errorMessage: `400: ${"x".repeat(1_500)} Unsupported parameter: stream_options` };
          inner.push({ type: "error", reason: "error", error } as never);
          inner.end(error as never);
          return;
        }
        inner.end({ role: "assistant", content: [], stopReason: "stop" } as never);
      });
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    await withFakeClock(async () => {
      const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k" });
      for await (const event of outer) void event;
    });
    expect(sent).toHaveLength(2);
  });

  it("keeps the status of an HTML error page and drops the page", async () => {
    const page = 'openai-compatible API error (503): 503 <!DOCTYPE html><html lang="en" id="facebook"><body>' + "x".repeat(5_000) + "</body></html>";
    const streamSimpleFn: StreamSimpleFn = () => {
      const inner = stream();
      queueMicrotask(() => inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage: page } as never));
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const { value: message } = await withFakeClock(async () => {
      const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k" });
      return outer.result();
    });
    expect(message.errorMessage).toBe("openai-compatible API error (503) (the server sent an HTML page)");
  });

  it("sends nothing when the signal is already aborted (the spend cap stops a turn between model calls)", async () => {
    const calls: CapturedCall[] = [];
    const streamSimpleFn: StreamSimpleFn = (model, context, options) => {
      calls.push({ model, context, options });
      return stream();
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const events = [];
    for await (const event of await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k", signal: AbortSignal.abort() })) {
      events.push(event);
    }
    expect(calls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
  });

  it("returns an injected stream function unchanged", () => {
    const injected: StreamFn = () => stream();
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamFn: injected });

    expect(runtime.buildStreamFn()).toBe(injected);
  });

  it("maps the fixed sampling defaults into stream options and lets caller headers override defaults", () => {
    const calls: CapturedCall[] = [];
    const streamSimpleFn: StreamSimpleFn = (model, context, options) => {
      calls.push({ model, context, options });
      return stream();
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const context: TranscriptContext = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
    const signal = new AbortController().signal;

    void runtime.buildStreamFn()(openRouterModel(), context, {
      apiKey: "test-key",
      signal,
      headers: { "X-Title": "Custom Title", "X-Extra": "1" },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].context).toBe(context);
    // StreamSimple path is wrapped with harness retry: inner receives maxRetries 0 so the
    // harness (not pi-ai) owns backoff+jitter+Retry-After.
    expect(calls[0].options).toMatchObject({
      apiKey: "test-key",
      signal,
      temperature: 0.3,
      timeoutMs: 90_000,
      maxRetries: 0,
      headers: {
        "HTTP-Referer": "https://github.com/tardigrde/obsidian-agentic-chat",
        "X-Title": "Custom Title",
        "X-Extra": "1",
      },
    });
  });

  it("removes the Authorization header when the provider key is the no-key placeholder", () => {
    const calls: CapturedCall[] = [];
    const streamSimpleFn: StreamSimpleFn = (model, context, options) => {
      calls.push({ model, context, options });
      return stream();
    };
    // A gateway with no key saved sends the placeholder.
    const runtime = new AgentStreamRuntime({ getSettings: () => settings({ openaiCompatibleApiKey: "" }), streamSimpleFn });

    void runtime.buildStreamFn()(openAICompatibleModel(), normalizeContext({ messages: [] }), {});

    expect(calls[0].options?.headers).toMatchObject({ authorization: null });
  });

  it("omits maxTokens so the provider decides output length", () => {
    const calls: CapturedCall[] = [];
    const streamSimpleFn: StreamSimpleFn = (model, context, options) => {
      calls.push({ model, context, options });
      return stream();
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });

    void runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }));

    expect(calls[0].options).not.toHaveProperty("maxTokens");
  });

  it("routes every provider through one stream path; without a proxy the provider picks its own fetch", () => {
    const calls: CapturedCall[] = [];
    const streamSimpleFn: StreamSimpleFn = (model, context, options) => {
      calls.push({ model, context, options });
      return stream();
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const context: TranscriptContext = normalizeContext({ messages: [] });

    void runtime.buildStreamFn()(openAICompatibleModel(), context, { apiKey: "test-key" });
    void runtime.buildStreamFn()(openRouterModel(), context, { apiKey: "test-key" });

    expect(calls.map((call) => call.model.provider)).toEqual(["openai-compatible", "openrouter"]);
    expect(calls[0].context).toBe(context);
    expect(calls[0].options).toMatchObject({ apiKey: "test-key", temperature: 0.3 });
    expect(calls.every((call) => call.options?.fetch === undefined)).toBe(true);
  });

  it("wires the configured proxy for every provider; noProxy keeps local Ollama direct", () => {
    const calls: CapturedCall[] = [];
    const streamSimpleFn: StreamSimpleFn = (model, context, options) => {
      calls.push({ model, context, options });
      return stream();
    };
    const runtime = new AgentStreamRuntime({
      getSettings: () => settings({ network: { proxyUrl: "http://proxy.example:3128", noProxy: "localhost,127.0.0.1" } }),
      streamSimpleFn,
    });
    const context: TranscriptContext = normalizeContext({ messages: [] });
    const ollama = buildModel({
      provider: "ollama",
      modelId: "qwen3",
      privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "",
      openaiCompatibleApiFormat: "chat-completions",
    });

    for (const model of [openRouterModel(), openAICompatibleModel(), ollama]) {
      void runtime.buildStreamFn()(model, context, { apiKey: "test-key" });
    }

    expect(calls.map((call) => typeof call.options?.fetch)).toEqual(["function", "function", "function"]);
  });

  it("keeps the thinking level on OpenRouter behind a proxy", async () => {
    proxied.requests.length = 0;
    const runtime = new AgentStreamRuntime({
      getSettings: () => settings({ network: { proxyUrl: "http://proxy.example:3128", noProxy: "" } }),
    });
    const model = { ...openRouterModel(), reasoning: true };

    const result = await runtime.buildStreamFn()(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
      apiKey: "test-key",
      reasoning: "high",
    });
    const message = await result.result();

    expect(JSON.parse(proxied.requests[0]?.body ?? "{}")).toMatchObject({ reasoning: { effort: "high" }, provider: { zdr: true } });
    expect(message.errorMessage).toBeUndefined();
  });

  it("a rejected-field retry is free: two transient failures first do not spend it (#587 review m7)", async () => {
    const script = [
      "503: Service Unavailable",
      "503: Service Unavailable",
      '400: {"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}',
      undefined,
    ];
    let calls = 0;
    const streamSimpleFn: StreamSimpleFn = () => {
      const errorMessage = script[Math.min(calls, script.length - 1)];
      calls += 1;
      const inner = stream();
      queueMicrotask(() => {
        if (errorMessage !== undefined) {
          inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage } as never);
        } else {
          inner.push({
            type: "done",
            reason: "stop",
            message: { role: "assistant", content: [{ type: "text", text: "recovered" }], stopReason: "stop" },
          } as never);
          inner.end({ role: "assistant", content: [{ type: "text", text: "recovered" }], stopReason: "stop" } as never);
        }
      });
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const { value: message } = await withFakeClock(async () => {
      const result = await runtime.buildStreamFn()(openAICompatibleModel(), normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
        apiKey: "k",
        maxRetries: 2,
      });
      return await result.result();
    });
    expect(calls).toBe(4);
    expect(message.errorMessage).toBeUndefined();
  });

  it("notices a refused reasoning field only once per model (#625 review)", async () => {
    const notified: string[] = [];
    let calls = 0;
    const streamSimpleFn: StreamSimpleFn = () => {
      calls += 1;
      const inner = stream();
      const failFirst = calls === 1;
      queueMicrotask(() => {
        if (failFirst) {
          inner.end({
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: '400: {"error":{"message":"reasoning_effort \'none\' is not supported for model"}}',
          } as never);
        } else {
          inner.end({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } as never);
        }
      });
      return inner;
    };
    const runtime = new AgentStreamRuntime({
      getSettings: () => settings({ openaiCompatibleBaseUrl: "https://llm.example/v1", openaiCompatibleApiFormat: "responses" }),
      streamSimpleFn,
      onRejectedField: (model, token) => notified.push(`${model.id}:${token}`),
    });
    const model = buildModel({
      provider: "openai-compatible",
      modelId: "notice-model",
      privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "https://llm.example/v1",
      openaiCompatibleApiFormat: "responses",
    });
    const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
    const first = await runtime.buildStreamFn()(model, context, { apiKey: "k", maxRetries: 2 });
    await first.result();
    const second = await runtime.buildStreamFn()(model, context, { apiKey: "k", maxRetries: 2 });
    await second.result();
    expect(notified).toEqual(["notice-model:reasoning"]);
  });



  it("a Retry-After on a successful 200 does not set the retry wait for a later stream error", async () => {
    let calls = 0;
    const streamSimpleFn: StreamSimpleFn = (model, _context, options) => {
      calls += 1;
      const inner = stream();
      const first = calls === 1;
      if (first) {
        // pi-ai calls onResponse for the 200 that starts the stream, before the body errors.
        void options?.onResponse?.({ status: 200, headers: { "retry-after": "60" } } as never, model);
      }
      queueMicrotask(() => {
        const base = {
          role: "assistant" as const,
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: Date.now(),
        };
        if (first) {
          inner.end({ ...base, stopReason: "error", errorMessage: "503: Service Unavailable" } as never);
        } else {
          const done = { ...base, content: [{ type: "text", text: "recovered" }], stopReason: "stop" as const };
          inner.push({ type: "done", reason: "stop", message: done } as never);
          inner.end(done as never);
        }
      });
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const { waitedMs } = await withFakeClock(async () => {
      const outer = await runtime.buildStreamFn()(openRouterModel(), normalizeContext({ messages: [] }), { apiKey: "k", maxRetries: 2 });
      return await outer.result();
    });
    expect(calls).toBe(2);
    // The plain ~500 ms backoff, not the unrelated 60 s header from the 200.
    expect(waitedMs).toBeLessThan(5_000);
  });

  it("sends a Responses model through the proxy asking for one JSON answer (#587)", async () => {
    proxied.requests.length = 0;
    const runtime = new AgentStreamRuntime({
      getSettings: () => settings({ network: { proxyUrl: "http://proxy.example:3128", noProxy: "" }, openaiCompatibleBaseUrl: "https://llm.example/v1", openaiCompatibleApiFormat: "responses" }),
    });
    const model = buildModel({
      provider: "openai-compatible",
      modelId: "muse-ember-1.1",
      privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "https://llm.example/v1",
      openaiCompatibleApiFormat: "responses",
    });

    const result = await runtime.buildStreamFn()(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
      apiKey: "test-key",
      reasoning: "high",
    });
    const message = await result.result();

    expect(proxied.requests[0]?.url).toBe("https://llm.example/v1/responses");
    expect(JSON.parse(proxied.requests[0]?.body ?? "{}")).toMatchObject({ stream: false, reasoning: { effort: "high" } });
    expect(message.errorMessage).toBeUndefined();
    expect(message.content).toEqual([expect.objectContaining({ type: "text", text: "ok" })]);
  });
});

describe("a key the caller passes (#806 review)", () => {
  it("is not used for a profile that is gone", async () => {
    const streamSimpleFn = vi.fn();
    const runtime = new AgentStreamRuntime({ getSettings: () => settings(), streamSimpleFn });
    const outer = await runtime.buildStreamFn()({ ...openRouterModel(), profileId: "p-gone" } as never, normalizeContext({ messages: [] }), { apiKey: "stale-key" });
    for await (const event of outer) void event;
    expect(streamSimpleFn).not.toHaveBeenCalled();
  });
});
