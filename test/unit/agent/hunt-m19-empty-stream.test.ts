import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { buildModel } from "../../../src/llm/models";
import { AgentStreamRuntime, type StreamSimpleFn } from "../../../src/agent/stream-runtime";

/**
 * M19: provider-contract tests promise a 200 answer with no usable content
 * is "an error the user sees, not a silent empty answer" (L6). The stream
 * runtime ends an empty successful stream (no text, no tool call, normal
 * stop) as a plain stop result with no errorMessage, so the UI shows
 * nothing: no answer, no error, no Retry.
 */
describe("M19 empty successful stream", () => {
  it("surfaces an error instead of a silent empty stop", async () => {
    const streamSimpleFn: StreamSimpleFn = () => {
      const inner = createAssistantMessageEventStream();
      const message = {
        role: "assistant", content: [], api: "openai-completions", provider: "openrouter", model: "m",
        usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: Date.now(),
      };
      queueMicrotask(() => {
        inner.push({ type: "start", partial: { ...message, content: [] } } as never);
        inner.push({ type: "done", reason: "stop", message } as never);
        inner.end(message as never);
      });
      return inner;
    };
    const runtime = new AgentStreamRuntime({ getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k" }), streamSimpleFn });
    const model = buildModel({
      provider: "openrouter", modelId: "openai/gpt-4o-mini",
      privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
      ollamaBaseUrl: "http://localhost:11434", openaiCompatibleBaseUrl: "http://localhost:3000/api",
      openaiCompatibleApiFormat: "chat-completions",
    });
    const outer = await runtime.buildStreamFn()(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), { apiKey: "k" });
    const result = await outer.result();
    // The exact text: a request that is refused before it is sent also has an error.
    expect(result.errorMessage).toBe("The model returned an empty response.");
  });
});
