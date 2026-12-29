import { afterEach, describe, expect, it } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { AgentStreamRuntime } from "../../../src/agent/stream-runtime";
import { markRejectedField, resetCapabilityStoreForTests } from "../../../src/llm/capability-store";
import { buildModel, thinkingChoices, type ModelConfig } from "../../../src/llm/models";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";
import { addProfile, updateProfile } from "../../../src/profile-settings";
import { mergeSettings } from "../../../src/settings-schema";

const BASE = "https://gw.example/v1";

function config(): ModelConfig {
  return {
    provider: "openai-compatible",
    modelId: "my-model",
    privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: BASE,
    openaiCompatibleApiFormat: "chat-completions",
  };
}

afterEach(() => {
  resetCapabilityStoreForTests();
  clearPricingCacheForTests();
});

describe("M10 rejected reasoning_effort menu", () => {
  it("does not offer effort levels the built model will not send", () => {
    markRejectedField("openai-compatible", BASE, "my-model", "openai-completions", "reasoning_effort");

    const model = buildModel(config(), "high");
    const compat = model.compat as { supportsReasoningEffort?: boolean } | undefined;
    // docs/guide/models.md: only levels the model accepts are offered, and a
    // rejected reasoning_effort is not sent again. thinkingChoices mirrors
    // the built model for Responses; the same invariant must hold here:
    // every offered level/off choice is sent through reasoning_effort.
    expect(compat?.supportsReasoningEffort).toBe(false);
    const offeredLevels = thinkingChoices(config()).filter((c) => c !== "default");
    expect(offeredLevels).toEqual([]);
  });

  it("scopes rejected fields by profileId in buildModel and outgoing stream payloads", async () => {
    markRejectedField("openai-compatible", BASE, "my-model", "openai-completions", "reasoning_effort", "p-custom-1");
    markRejectedField("openai-compatible", BASE, "my-model", "openai-completions", "stream_options", "p-custom-1");

    const customModel = buildModel({ ...config(), profileId: "p-custom-1" }, "high");
    const startingModel = buildModel(config(), "high");
    expect((customModel.compat as { supportsReasoningEffort?: boolean; supportsUsageInStreaming?: boolean }).supportsReasoningEffort).toBe(false);
    expect((customModel.compat as { supportsUsageInStreaming?: boolean }).supportsUsageInStreaming).toBe(false);
    // Starting profile on the same base URL is unaffected.
    expect((startingModel.compat as { supportsReasoningEffort?: boolean; supportsUsageInStreaming?: boolean }).supportsReasoningEffort).toBe(true);
    expect((startingModel.compat as { supportsUsageInStreaming?: boolean }).supportsUsageInStreaming).toBe(true);

    // Outgoing onPayload filtering must also use profileId so retries strip rejected fields for custom profiles.
    const settings = mergeSettings({ provider: "openai-compatible" });
    const id = addProfile(settings, "openai-compatible");
    updateProfile(settings, id, { baseUrl: BASE, model: "my-model", apiKey: "sk-custom" });
    markRejectedField("openai-compatible", BASE, "my-model", "openai-completions", "reasoning_effort", id);
    markRejectedField("openai-compatible", BASE, "my-model", "openai-completions", "stream_options", id);

    let filteredPayload: Record<string, unknown> | undefined;
    const runtime = new AgentStreamRuntime({
      getSettings: () => settings,
      streamSimpleFn: (m, _ctx, opts) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          filteredPayload = (await opts?.onPayload?.(
            { model: "my-model", reasoning_effort: "high", stream_options: { include_usage: true } },
            m,
          )) as Record<string, unknown>;
          stream.push({
            type: "done",
            reason: "stop",
            message: {
              role: "assistant",
              content: [],
              api: m.api,
              provider: m.provider,
              model: m.id,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            },
          });
          stream.end();
        })();
        return stream;
      },
    });
    const profiledModel = buildModel({ ...config(), profileId: id }, "high");
    const stream = await runtime.buildStreamFn()(profiledModel, { messages: [] } as never, { maxRetries: 0 });
    for await (const _ of stream) {
      // drain
    }
    expect(filteredPayload).toEqual({ model: "my-model" });
  });
});
