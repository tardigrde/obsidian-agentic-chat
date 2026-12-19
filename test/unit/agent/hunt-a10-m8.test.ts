import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeContext, type Context } from "@earendil-works/pi-ai";
import { setRequestUrlHandler } from "../../mocks/obsidian";
import { buildModel } from "../../../src/llm/models";
import { createAgentModels } from "../../../src/llm/providers";

const ping: Context = { messages: [{ role: "user", content: "ping", timestamp: 1 }] };
const sse = 'data: {"id":"c1","object":"chat.completion.chunk","model":"llama3.1","choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":null}]}\n\ndata: {"id":"c1","object":"chat.completion.chunk","model":"llama3.1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n';

afterEach(() => {
  setRequestUrlHandler(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("hunt M8: Ollama transport", () => {
  it("routes Ollama chat through Obsidian requestUrl, not renderer fetch", async () => {
    const requestUrlCalls: string[] = [];
    setRequestUrlHandler(async (request) => {
      requestUrlCalls.push(request.url);
      return { status: 200, text: sse, headers: { "content-type": "text/event-stream" } };
    });
    const globalFetch = vi.fn(async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", globalFetch);

    const model = buildModel({
      provider: "ollama",
      modelId: "llama3.1",
      privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: true },
      ollamaBaseUrl: "http://192.168.1.10:11434",
      openaiCompatibleBaseUrl: "http://localhost:3000/api",
      openaiCompatibleApiFormat: "chat-completions",
    });

    const stream = createAgentModels().streamSimple(model, normalizeContext(ping), { apiKey: "ollama" });
    const result = await stream.result();

    expect(result.errorMessage).toBeUndefined();
    expect(requestUrlCalls.length).toBeGreaterThan(0);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});
