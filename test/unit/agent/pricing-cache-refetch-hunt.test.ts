import { afterEach, describe, expect, it, vi } from "vitest";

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
  modelCatalogStatus,
  waitForCatalogFetchForTests,
} from "../../../src/llm/pricing-cache";
import { FakeAdapter } from "../../support/fake-adapter";

const FILE = ".obsidian/plugins/agentic-chat/pricing-cache.json";
const payload = {
  data: [
    {
      id: "acme/model",
      name: "Acme",
      context_length: 1000,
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

describe("M4 catalog refetch after startup retries fail", () => {
  it("refetches on a later lookup when there is still no cache", async () => {
    vi.useFakeTimers();
    // Offline at startup: initial fetch + all three backoff retries fail.
    requestUrl.mockResolvedValue({ status: 503, text: "down", headers: {} });
    const adapter = new FakeAdapter();
    await adapter.mkdir(".obsidian/plugins/agentic-chat");
    pricingCache.initPricingCache(
      { vault: { adapter, configDir: ".obsidian" } } as never,
      { manifest: { dir: ".obsidian/plugins/agentic-chat", id: "agentic-chat" } } as never,
    );
    await waitForCatalogFetchForTests();
    for (const delay of CATALOG_RETRY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(delay);
      await waitForCatalogFetchForTests();
    }
    expect(modelCatalogStatus().failedAttempts).toBeGreaterThan(0);
    expect(modelCatalogStatus().models).toBe(0);
    const callsWhenRetriesDone = requestUrl.mock.calls.length;

    // Back online, well past the on-demand throttle. A lookup for the model
    // is the documented "next on-demand refetch" (pricing-cache.ts:37).
    requestUrl.mockResolvedValue({ status: 200, text: JSON.stringify(payload), headers: {} });
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    findCatalogModel("openrouter", "acme/model");
    await waitForCatalogFetchForTests();

    expect(requestUrl.mock.calls.length).toBeGreaterThan(callsWhenRetriesDone);
    expect(findCatalogModel("openrouter", "acme/model")?.info.id).toBe("acme/model");
    expect(adapter.files.has(FILE)).toBe(true);
  });
});
