import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";

/**
 * U4 #6: the vault's catalog file was written by a release before the image
 * flag (no `version`, no `im` on any model). The plugin loaded it, started one
 * background fetch that failed, and called a vision model text-only. Load the
 * file from disk the way a plugin start does, then build the model.
 */

const requestUrl = vi.fn();
vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requestUrl: (...args: unknown[]) => requestUrl(...args),
}));

import * as pricingCache from "../../../src/llm/pricing-cache";
import {
  CATALOG_RETRY_DELAYS_MS,
  clearPricingCacheForTests,
  findCatalogModel,
  isPricingUnknown,
  loadPricingCacheFromFileForTests,
  modelCatalogStatus,
  seedPricingCacheForTests,
  waitForCatalogFetchForTests,
} from "../../../src/llm/pricing-cache";
import { buildModel, resolveTurnModel, thinkingChoices, type ModelConfig } from "../../../src/llm/models";
import { parseModelList } from "../../../src/llm/capabilities";
import { parseModelsPayload } from "../../../src/llm/model-catalog";
import { FakeAdapter } from "../../support/fake-adapter";

const FILE = ".obsidian/plugins/agentic-chat/pricing-cache.json";
const V1 = readFileSync("test/fixtures/pricing-cache/v1-no-image-flag.json", "utf8");

function config(modelId: string, provider: ModelConfig["provider"] = "openrouter"): ModelConfig {
  return {
    provider,
    modelId,
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: true },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: "chat-completions",
  };
}

const catalogPayload = {
  data: [
    {
      id: "deepseek/deepseek-v4.1-flash-1017",
      name: "DeepSeek V4.1 Flash",
      context_length: 163840,
      architecture: { input_modalities: ["text", "image"] },
      pricing: { prompt: "0.0000001", completion: "0.0000004" },
      supported_parameters: ["tools"],
      reasoning: { supported_efforts: ["high"], default_effort: "high" },
    },
    {
      id: "deepseek/deepseek-v4-pro",
      name: "DeepSeek V4 Pro",
      context_length: 163840,
      architecture: { input_modalities: ["text"] },
      pricing: { prompt: "0.000001", completion: "0.000002" },
      supported_parameters: ["tools"],
    },
  ],
};

afterEach(() => {
  clearPricingCacheForTests();
  requestUrl.mockReset();
  vi.useRealTimers();
});

describe("a model that must reason (OpenRouter reasoning.mandatory)", () => {
  it("is not offered Off, and a stored Off runs as Default", () => {
    seedPricingCacheForTests({});
    const answer = parseModelList({ data: [{ id: "acme/thinker", reasoning: { mandatory: true, supported_efforts: ["high"] } }] }, "acme/thinker");
    expect(answer?.mandatory).toBe(true);
    expect(parseModelsPayload({ data: [{ id: "acme/thinker", reasoning: { mandatory: true } }] })?.[0].mandatoryReasoning).toBe(true);
    seedPricingCacheForTests({
      "acme/thinker": { id: "acme/thinker", n: "Thinker", c: 1000, m: 100, pi: 1, po: 1, pr: 0, pw: 0, t: 1, re: 1, tlm: null, mo: 1 },
    });
    expect(thinkingChoices(config("acme/thinker"))).not.toContain("off");
    expect(resolveTurnModel(config("acme/thinker"), "off").choice).toBe("default");
  });
});

describe("model catalog from an older release (U4 #6)", () => {
  it("a v1 file with no image flag never makes a vision model text-only, even when the refresh fails", async () => {
    requestUrl.mockResolvedValue({ status: 503, text: "{}" });
    const adapter = new FakeAdapter({ [FILE]: V1 });
    // A plugin start: the same entry point main.ts calls.
    pricingCache.initPricingCache(
      { vault: { adapter, configDir: ".obsidian" } } as never,
      { manifest: { dir: ".obsidian/plugins/agentic-chat", id: "agentic-chat" } } as never,
    );
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));

    expect(buildModel(config("deepseek/deepseek-v4.1-flash-1017")).input).toEqual(["text", "image"]);
    // Pricing from the old file still applies.
    expect(buildModel(config("deepseek/deepseek-v4.1-flash-1017")).cost.input).toBe(0.1);
  });

  it("a failed refresh is visible to /doctor, not only in the console", async () => {
    requestUrl.mockResolvedValue({ status: 503, text: "{}" });
    const adapter = new FakeAdapter({ [FILE]: V1 });
    await loadPricingCacheFromFileForTests(adapter as unknown as DataAdapter, FILE);
    await waitForCatalogFetchForTests();
    expect(modelCatalogStatus()).toMatchObject({ outdated: true, models: 2, lastError: expect.stringContaining("503"), failedAttempts: 1 });
  });

  it("retries a failed fetch with backoff and rewrites the file once it succeeds", async () => {
    vi.useFakeTimers();
    requestUrl.mockResolvedValueOnce({ status: 503, text: "{}" }).mockResolvedValue({ status: 200, text: JSON.stringify(catalogPayload) });
    const adapter = new FakeAdapter({ [FILE]: V1 });
    await loadPricingCacheFromFileForTests(adapter as unknown as DataAdapter, FILE);
    await waitForCatalogFetchForTests();
    expect(requestUrl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CATALOG_RETRY_DELAYS_MS[0]);
    await waitForCatalogFetchForTests();
    expect(requestUrl).toHaveBeenCalledTimes(2);
    const written = JSON.parse(adapter.files.get(FILE) ?? "{}") as { version?: number; models: Record<string, { im?: number; de?: string }> };
    expect(written.version).toBe(5);
    expect(written.models["deepseek/deepseek-v4-pro"]?.im).toBe(0);
    // The catalog default effort survives compaction into the cache file (#593 B10).
    expect(written.models["deepseek/deepseek-v4.1-flash-1017"]?.de).toBe("high");
    expect(modelCatalogStatus()).toMatchObject({ outdated: false, lastError: null, failedAttempts: 0 });
    // A known text-only model stays text-only.
    expect(buildModel(config("deepseek/deepseek-v4-pro")).input).toEqual(["text"]);
  });

  it("a model id that is an Object member name has no catalog row", async () => {
    // A miss asks for a refresh: answer it, so no fetch outlives the test.
    requestUrl.mockResolvedValue({ status: 503, text: "{}" });
    seedPricingCacheForTests({});
    expect(findCatalogModel("openrouter", "constructor")).toBeUndefined();
    expect(isPricingUnknown("openrouter", "toString")).toBe(true);
    await waitForCatalogFetchForTests();
  });

  it("a version 3 file is outdated after the default-effort bump (#593 B10)", async () => {
    requestUrl.mockResolvedValue({ status: 503, text: "{}" });
    const v3 = JSON.stringify({
      version: 3,
      fetchedAt: Date.now(),
      models: { "x/model": { id: "x/model", n: "x", c: 1000, m: 100, pi: 0, po: 0, pr: 0, pw: 0, t: 1, re: 1, tlm: null } },
    });
    const adapter = new FakeAdapter({ [FILE]: v3 });
    await loadPricingCacheFromFileForTests(adapter as unknown as DataAdapter, FILE);
    await waitForCatalogFetchForTests();
    expect(modelCatalogStatus()).toMatchObject({ outdated: true, models: 1 });
  });

  it("OpenAI-compatible and Ollama always allow images; the provider answers", () => {
    expect(buildModel(config("any-model", "openai-compatible")).input).toEqual(["text", "image"]);
    expect(buildModel(config("llava", "ollama")).input).toEqual(["text", "image"]);
  });
});
