import { describe, expect, it } from "vitest";
import type { WebFetcher } from "../../../src/tools/web-fetch";
import { attemptAsync } from "../support/attempt";
import { createWebSearchTool, type WebSearchConfig } from "../../../src/tools/web-search";

/** M21: a GET web_search whose send times out (no answer) is transient like a
 * GET network error (status 0), which retries (#595). The first send stalls
 * past the timeout; the retry answers. */
describe("M21 GET web_search timeout retry", () => {
  it.fails("A04-M21: retries a timed-out GET send and returns the result", async () => {
    let calls = 0;
    const fetcher: WebFetcher = async (_request, signal) => {
      calls += 1;
      void signal;
      if (calls === 1) return new Promise<never>(() => undefined);
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ web: { results: [{ title: "T", url: "https://t.example", description: "c" }] } }),
      };
    };
    const config: WebSearchConfig = {
      provider: "brave",
      apiKey: "k",
      searxngUrl: "",
      maxResults: 5,
      fetcher,
      retryDelaysMs: [0, 0, 0],
      timeoutMs: 20,
    };
    const tool = createWebSearchTool(config);
    const outcome = await attemptAsync(() => tool.execute("call-1", { query: "retry me" } as never));
    expect(outcome.error).toBeUndefined();
    const details = (outcome.value?.details ?? {}) as Record<string, unknown>;
    expect(calls).toBe(2);
    expect(details.count).toBe(1);
  });
});
