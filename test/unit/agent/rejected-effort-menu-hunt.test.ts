import { afterEach, describe, expect, it } from "vitest";
import { markRejectedField, resetCapabilityStoreForTests } from "../../../src/llm/capability-store";
import { buildModel, thinkingChoices, type ModelConfig } from "../../../src/llm/models";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";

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
});
