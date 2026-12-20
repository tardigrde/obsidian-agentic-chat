import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { AgentTurnConfiguration } from "../../../src/agent/turn-configuration";
import type { ModelConfig } from "../../../src/llm/models";
import { seedPricingCacheForTests } from "../../../src/llm/pricing-cache";

function settings(overrides: Partial<AgenticChatSettings> = {}): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    openrouterModel: "default/model",
    ollamaModel: "llama3.1",
    thinkingLevel: "low",
    ...overrides,
  };
}

describe("AgentTurnConfiguration", () => {
  it("resolves the active model from the saved settings", () => {
    const state = settings();
    const turns = new AgentTurnConfiguration({ getSettings: () => state });

    expect(turns.getActiveModelId()).toBe("default/model");
    expect(turns.modelConfigForTurn().modelId).toBe("default/model");

    state.provider = "ollama";

    expect(turns.getActiveModelId()).toBe("llama3.1");
    expect(turns.modelConfigForTurn().modelId).toBe("llama3.1");
  });

  it("clamps the active thinking level to the active model support", () => {
    const turns = new AgentTurnConfiguration({
      getSettings: () => settings({ thinkingLevel: "xhigh" }),
      resolveSupportedThinkingLevels: () => ["off", "low"],
    });

    expect(turns.getActiveThinkingLevel()).toBe("low");
  });

  it("caches supported thinking levels by active model id", () => {
    let calls = 0;
    const state = settings();
    const turns = new AgentTurnConfiguration({
      getSettings: () => state,
      resolveSupportedThinkingLevels: (config: ModelConfig) => {
        calls += 1;
        return config.modelId === "next/model" ? ["off", "high"] : ["off", "low"];
      },
    });

    expect(turns.getActiveThinkingLevels()).toEqual(["off", "low"]);
    expect(turns.getActiveThinkingLevels()).toEqual(["off", "low"]);
    expect(calls).toBe(1);

    state.openrouterModel = "next/model";

    expect(turns.getActiveThinkingLevels()).toEqual(["off", "high"]);
    expect(calls).toBe(2);
  });

  it("recomputes the choices when the model catalog lands", () => {
    let calls = 0;
    const turns = new AgentTurnConfiguration({
      getSettings: () => settings(),
      resolveSupportedThinkingLevels: () => {
        calls += 1;
        return ["off", "low"];
      },
    });
    expect(turns.getActiveThinkingLevels()).toEqual(["off", "low"]);
    seedPricingCacheForTests({});
    expect(turns.getActiveThinkingLevels()).toEqual(["off", "low"]);
    expect(calls).toBe(2);
  });

  it("recomputes the choices when the base URL changes under the same model id", () => {
    let current = settings({ provider: "openai-compatible", openaiCompatibleModel: "same-model", openaiCompatibleBaseUrl: "https://a.example/v1" });
    const turns = new AgentTurnConfiguration({
      getSettings: () => current,
      resolveSupportedThinkingLevels: (config: ModelConfig) =>
        config.openaiCompatibleBaseUrl.includes("a.example") ? ["default", "low"] : ["default", "high"],
    });
    expect(turns.getActiveThinkingLevels()).toEqual(["default", "low"]);
    current = settings({ provider: "openai-compatible", openaiCompatibleModel: "same-model", openaiCompatibleBaseUrl: "https://b.example/v1" });
    expect(turns.getActiveThinkingLevels()).toEqual(["default", "high"]);
  });

});
