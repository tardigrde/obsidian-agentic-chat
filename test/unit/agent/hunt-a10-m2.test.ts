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
  modelCatalogStatus,
  waitForCatalogFetchForTests,
} from "../../../src/llm/pricing-cache";
import { FakeAdapter } from "../../support/fake-adapter";

const FILE = ".obsidian/plugins/agentic-chat/pricing-cache.json";
const stale = JSON.stringify({
  version: 5,
  fetchedAt: Date.now() - 4 * 24 * 60 * 60 * 1000,
  models: {
    "acme/model": { id: "acme/model", n: "Model", c: 128000, m: 8192, pi: 1, po: 2, pr: 0, pw: 0, t: 1, re: 0, tlm: null, im: 1 },
  },
});

afterEach(() => {
  clearPricingCacheForTests();
  requestUrl.mockReset();
  vi.useRealTimers();
});

describe("hunt M2: empty/malformed catalog reply", () => {
  it.each([
    ["empty object", "{}"],
    ["empty data", JSON.stringify({ data: [] })],
    ["null", "null"],
    ["all-invalid rows", JSON.stringify({ data: [{ id: 7 }] })],
  ])("%s keeps the stale cache instead of overwriting it", async (_name, text) => {
    requestUrl.mockResolvedValue({ status: 200, text });
    const adapter = new FakeAdapter({ [FILE]: stale });
    await loadPricingCacheFromFileForTests(adapter as unknown as DataAdapter, FILE);
    await waitForCatalogFetchForTests();
    expect(modelCatalogStatus().models).toBe(1);
    expect(JSON.parse(adapter.files.get(FILE) ?? "{}")).toMatchObject({ models: { "acme/model": expect.anything() } });
  });
});
