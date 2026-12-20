import { afterEach, describe, expect, it } from "vitest";
import { normalizeContext, type Context } from "@earendil-works/pi-ai";
import { buildModel } from "../../../src/llm/models";
import { createModelFetch, obsidianOpenAICompletionsApi } from "../../../src/llm/openai-compatible-request";
import { clearPricingCacheForTests, seedPricingCacheForTests } from "../../../src/llm/pricing-cache";
import type { WebFetcher } from "../../../src/tools/web-fetch";

const ping: Context = { messages: [{ role: "user", content: "ping", timestamp: 1 }] };

/** A10-M6: the gateway streams SSE although the request says stream:false, and sends no usage.
 * Owner decision: the cost must show as unknown, not as a known $0 (so a spend cap is not silently blind).
 * How "unknown" is represented for a priced model is not decided yet (the price and cap layer decides "unknown" in
 * isSessionPriceUnknown). Until the fix lands, the row asserts the one thing the decision forbids: a silent known zero.
 * When the fix lands, point this row at the chosen representation. */
describe("A10-M6 gateway streams SSE with no usage despite stream:false", () => {
  afterEach(() => clearPricingCacheForTests());

  it("A10-M6: a priced model's reply with no usage from the gateway is not left as a known zero cost", async () => {
    seedPricingCacheForTests({
      "vendor/priced": { id: "vendor/priced", n: "Priced", c: 128_000, m: 16_384, pi: 1, po: 2, pr: 0, pw: 0, t: 1 as const, re: 0 as const, tlm: null, im: 1 as const },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    const bodies: string[] = [];
    const sse = [
      'data: {"id":"c1","object":"chat.completion.chunk","model":"vendor/priced","choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"vendor/priced","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const fetcher: WebFetcher = async (request) => {
      bodies.push(request.body ?? "");
      return { status: 200, text: sse, headers: { "content-type": "text/event-stream" } };
    };
    const model = buildModel({
      provider: "openai-compatible",
      modelId: "vendor/priced",
      privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "https://llm.example/v1",
      openaiCompatibleApiFormat: "chat-completions",
    });
    expect(model.cost.input).toBeGreaterThan(0);

    const stream = obsidianOpenAICompletionsApi().streamSimple(model, normalizeContext(ping), {
      apiKey: "k",
      fetch: createModelFetch(fetcher),
    });
    for await (const _event of stream) void _event;
    const result = await stream.result();

    expect(JSON.parse(bodies[0] ?? "{}")).toMatchObject({ stream: false });
    expect(result.content).toEqual([{ type: "text", text: "pong" }]);
    const usage = result.usage as typeof result.usage & { unknown?: boolean; cost: { unknown?: boolean } };
    expect(usage.cost.total > 0 || usage.unknown === true || usage.cost.unknown === true).toBe(true);
  });
});

describe("A10-M6 missing usage probe ignores null usage and text", () => {
  afterEach(() => clearPricingCacheForTests());

  it("treats usage:null and assistant text containing usage as missing", async () => {
    seedPricingCacheForTests({
      "vendor/priced": { id: "vendor/priced", n: "Priced", c: 128_000, m: 16_384, pi: 1, po: 2, pr: 0, pw: 0, t: 1 as const, re: 0 as const, tlm: null, im: 1 as const },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    const sse = [
      'data: {"id":"c1","object":"chat.completion.chunk","model":"vendor/priced","choices":[{"index":0,"delta":{"content":"see usage docs"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"vendor/priced","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":null}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const fetcher: WebFetcher = async () => ({ status: 200, text: sse, headers: { "content-type": "text/event-stream" } });
    const model = buildModel({
      provider: "openai-compatible",
      modelId: "vendor/priced",
      privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "https://llm.example/v1",
      openaiCompatibleApiFormat: "chat-completions",
    });
    const stream = obsidianOpenAICompletionsApi().streamSimple(model, normalizeContext(ping), {
      apiKey: "k",
      fetch: createModelFetch(fetcher),
    });
    for await (const _event of stream) void _event;
    const result = await stream.result();

    expect(result.content).toEqual([{ type: "text", text: "see usage docs" }]);
    const usage = result.usage as typeof result.usage & { unknown?: boolean; cost: { unknown?: boolean } };
    expect(usage.cost.total > 0 || usage.unknown === true || usage.cost.unknown === true).toBe(true);
  });
});

describe("A10-M6 explicit zero usage", () => {
  afterEach(() => clearPricingCacheForTests());

  it("keeps an explicit zero-token usage as a known zero, not unknown", async () => {
    seedPricingCacheForTests({
      "vendor/priced": { id: "vendor/priced", n: "Priced", c: 128_000, m: 16_384, pi: 1, po: 2, pr: 0, pw: 0, t: 1 as const, re: 0 as const, tlm: null, im: 1 as const },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    const sse = [
      'data: {"id":"c1","object":"chat.completion.chunk","model":"vendor/priced","choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"vendor/priced","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"vendor/priced","choices":[],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const fetcher: WebFetcher = async () => ({ status: 200, text: sse, headers: { "content-type": "text/event-stream" } });
    const model = buildModel({
      provider: "openai-compatible",
      modelId: "vendor/priced",
      privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "https://llm.example/v1",
      openaiCompatibleApiFormat: "chat-completions",
    });
    const stream = obsidianOpenAICompletionsApi().streamSimple(model, normalizeContext(ping), {
      apiKey: "k",
      fetch: createModelFetch(fetcher),
    });
    for await (const _event of stream) void _event;
    const result = await stream.result();
    expect(result.content).toEqual([{ type: "text", text: "pong" }]);
    const usage = result.usage as typeof result.usage & { unknown?: boolean; cost: { unknown?: boolean } };
    expect(usage.unknown).not.toBe(true);
    expect(usage.cost.unknown).not.toBe(true);
  });
});
