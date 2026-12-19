import { afterEach, describe, expect, it } from "vitest";
import { buildModel, type ModelConfig } from "../../../src/llm/models";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";

// ADR 0015: an unknown window disables auto-compaction rather than guessing 128k.
function config(): ModelConfig {
  return {
    provider: "openrouter",
    modelId: "made-up/not-in-catalog",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: "chat-completions",
  };
}

describe("M3: OpenRouter model missing from the catalog", () => {
  afterEach(() => clearPricingCacheForTests());

  it("gets no guessed context window (0 = unknown, compaction off), not 128k", () => {
    clearPricingCacheForTests();
    expect(buildModel(config()).contextWindow).toBe(0);
  });
});
