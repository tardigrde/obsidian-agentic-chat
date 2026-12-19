import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";

const requestUrl = vi.fn();
vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requestUrl: (...args: unknown[]) => requestUrl(...args),
}));

import {
  clearPricingCacheForTests,
  loadPricingCacheFromFileForTests,
  waitForCatalogFetchForTests,
} from "../../../src/llm/pricing-cache";
import { resolveTurnModel, thinkingChoices, type ModelConfig } from "../../../src/llm/models";
import { FakeAdapter } from "../../support/fake-adapter";

const FILE = ".obsidian/plugins/agentic-chat/pricing-cache.json";

function config(modelId: string): ModelConfig {
  return {
    provider: "openrouter",
    modelId,
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: true },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: "chat-completions",
  };
}

describe("M9: pre-mo pricing cache (v4) for a mandatory-reasoning model", () => {
  afterEach(() => {
    clearPricingCacheForTests();
    requestUrl.mockReset();
  });

  it("does not offer Off while the refresh is failing offline", async () => {
    requestUrl.mockResolvedValue({ status: 503, text: "{}" });
    // v4 file: no `mo` field anywhere (the field did not exist yet).
    const v4 = JSON.stringify({
      version: 4,
      fetchedAt: Date.now(),
      models: {
        "acme/thinker": { id: "acme/thinker", n: "Thinker", c: 1000, m: 100, pi: 1, po: 1, pr: 0, pw: 0, t: 1, re: 1, tlm: { high: "high" } },
      },
    });
    const adapter = new FakeAdapter({ [FILE]: v4 });
    await loadPricingCacheFromFileForTests(adapter as unknown as DataAdapter, FILE);
    await waitForCatalogFetchForTests();

    expect(thinkingChoices(config("acme/thinker"))).not.toContain("off");
    expect(resolveTurnModel(config("acme/thinker"), "off").choice).not.toBe("off");
  });
});
