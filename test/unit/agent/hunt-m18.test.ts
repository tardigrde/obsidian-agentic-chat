import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { buildModel } from "../../../src/llm/models";
import { AgentStreamRuntime, type StreamSimpleFn } from "../../../src/agent/stream-runtime";

describe("M18 stop during retry wait", () => {
  it("emits only the shortened provider error, not the raw HTML page", async () => {
    const page = "503 Service Unavailable <!DOCTYPE html><html><body>" + "x".repeat(5000) + "</body></html>";
    const controller = new AbortController();
    const streamSimpleFn: StreamSimpleFn = () => {
      const inner = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const error = { role: "assistant", content: [], stopReason: "error", errorMessage: page };
        inner.push({ type: "error", reason: "error", error } as never);
        inner.end(error as never);
      });
      return inner;
    };
    const notices: Array<string | undefined> = [];
    const runtime = new AgentStreamRuntime({
      getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k" }),
      streamSimpleFn,
      onRetryStatus: (notice) => {
        notices.push(notice);
        if (notice) controller.abort();
      },
    });
    const model = buildModel({
      provider: "openrouter",
      modelId: "openai/gpt-4o-mini",
      privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
      ollamaBaseUrl: "http://localhost:11434",
      openaiCompatibleBaseUrl: "http://localhost:3000/api",
      openaiCompatibleApiFormat: "chat-completions",
    });
    const outer = await runtime.buildStreamFn({ reportRetries: true })(model, normalizeContext({ messages: [] }), {
      apiKey: "k",
      signal: controller.signal,
    });
    const events: AssistantMessageEvent[] = [];
    for await (const event of outer) events.push(event);
    const result = await outer.result();

    expect(notices[0]).toContain("retry 1");
    const shown = events
      .map((e) => (e.type === "error" ? (e as { error?: { errorMessage?: string } }).error?.errorMessage : undefined))
      .filter((v): v is string => typeof v === "string");
    for (const text of shown) {
      expect(text).not.toContain("<!DOCTYPE");
      expect(text.length).toBeLessThanOrEqual(1001);
    }
    expect(result.stopReason).toBe("aborted");
  });
});
