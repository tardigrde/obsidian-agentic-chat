import { describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../../../src/tools/web-fetch";
import { createWebSearchTool, type WebSearchConfig } from "../../../src/tools/web-search";
import { plainTextFromHtml } from "../../../src/utils/html-entities";
import { scriptDataOf } from "../../../src/tools/result";
import { createCurrentTimeTool } from "../../../src/tools/current-time-tool";

function stubFetcher(
  response: Partial<WebHttpResponse>,
  onRequest?: (request: WebHttpRequest) => void,
): WebFetcher {
  return async (request) => {
    onRequest?.(request);
    return { status: 200, text: "", headers: {}, ...response };
  };
}

function baseConfig(overrides: Partial<WebSearchConfig> = {}): WebSearchConfig {
  return {
    provider: "tavily",
    apiKey: "tvly-key",
    searxngUrl: "",
    maxResults: 5,
    fetcher: stubFetcher({ text: "{}" }),
    retryDelaysMs: [0, 0, 0],
    ...overrides,
  };
}

async function run(tool: AgentTool, params: unknown): Promise<{ text: string; details: Record<string, unknown> }> {
  const result = await tool.execute("call-1", params as never);
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return { text, details: (result.details ?? {}) as Record<string, unknown> };
}

describe("web_search tool", () => {
  it("queries Tavily and parses results", async () => {
    let seen: WebHttpRequest | undefined;
    const fetcher = stubFetcher(
      {
        text: JSON.stringify({
          results: [
            { title: "First", url: "https://a.example/1", content: "snippet one" },
            { title: "Second", url: "https://b.example/2", content: "snippet two" },
          ],
        }),
      },
      (req) => {
        seen = req;
      },
    );
    const tool = createWebSearchTool(baseConfig({ fetcher }));
    const { text, details } = await run(tool, { query: "obsidian plugins" });

    expect(seen?.url).toBe("https://api.tavily.com/search");
    expect(seen?.method).toBe("POST");
    expect(seen?.headers?.Authorization).toBe("Bearer tvly-key");
    expect(JSON.parse(seen?.body ?? "{}")).toMatchObject({ query: "obsidian plugins", max_results: 5 });
    expect(details.count).toBe(2);
    expect(text).toContain("1. First");
    expect(text).toContain("https://a.example/1");
    expect(text).toContain("snippet one");
  });

  it("builds a Brave GET request and parses web.results", async () => {
    let seen: WebHttpRequest | undefined;
    const fetcher = stubFetcher(
      {
        text: JSON.stringify({ web: { results: [{ title: "B", url: "https://brave.example", description: "desc" }] } }),
      },
      (req) => {
        seen = req;
      },
    );
    const tool = createWebSearchTool(baseConfig({ provider: "brave", apiKey: "brave-key", fetcher }));
    const { details } = await run(tool, { query: "cats" });

    expect(seen?.url).toContain("https://api.search.brave.com/res/v1/web/search?");
    expect(seen?.url).toContain("q=cats");
    expect(seen?.headers?.["X-Subscription-Token"]).toBe("brave-key");
    expect(details.count).toBe(1);
  });

  it("builds a SearXNG GET request against the configured instance", async () => {
    let seen: WebHttpRequest | undefined;
    const fetcher = stubFetcher(
      { text: JSON.stringify({ results: [{ title: "S", url: "https://s.example", content: "c" }] }) },
      (req) => {
        seen = req;
      },
    );
    const tool = createWebSearchTool(
      baseConfig({ provider: "searxng", apiKey: "", searxngUrl: "https://searx.example/", fetcher }),
    );
    const { details } = await run(tool, { query: "dogs" });

    expect(seen?.url).toContain("https://searx.example/search?");
    expect(seen?.url).toContain("format=json");
    expect(details.count).toBe(1);
  });

  it("errors clearly when the provider is unconfigured", async () => {
    const tavily = createWebSearchTool(baseConfig({ apiKey: "" }));
    await expect(run(tavily, { query: "x" })).rejects.toThrow(/Tavily API key/i);

    const searxng = createWebSearchTool(baseConfig({ provider: "searxng", apiKey: "", searxngUrl: "" }));
    await expect(run(searxng, { query: "x" })).rejects.toThrow(/SearXNG/i);
  });

  it("clamps the requested result count and forwards it", async () => {
    let seen: WebHttpRequest | undefined;
    const fetcher = stubFetcher({ text: JSON.stringify({ results: [] }) }, (req) => {
      seen = req;
    });
    const tool = createWebSearchTool(baseConfig({ fetcher }));
    await run(tool, { query: "x", maxResults: 999 });
    expect(JSON.parse(seen?.body ?? "{}").max_results).toBe(10);
  });

  it("reports an empty result set without throwing", async () => {
    const tool = createWebSearchTool(baseConfig({ fetcher: stubFetcher({ text: JSON.stringify({ results: [] }) }) }));
    const { text, details } = await run(tool, { query: "nothing here" });
    expect(details.count).toBe(0);
    expect(text).toContain("No web results");
  });

  it("errors on a non-2xx response", async () => {
    const tool = createWebSearchTool(baseConfig({ fetcher: stubFetcher({ status: 500, text: "boom" }) }));
    await expect(run(tool, { query: "x" })).rejects.toThrow(/HTTP 500/);
  });

  it("A09-M28: reports a malformed 200 answer as an error instead of No web results", async () => {
    const html = createWebSearchTool(baseConfig({ fetcher: stubFetcher({ text: "<html>captive portal</html>" }) }));
    await expect(run(html, { query: "x" })).rejects.toThrow(/web_search failed via tavily:.*(JSON|malformed)/i);

    const missing = createWebSearchTool(baseConfig({ fetcher: stubFetcher({ text: "{}" }) }));
    await expect(run(missing, { query: "x" })).rejects.toThrow(/web_search failed via tavily:.*malformed/i);
  });

  it("A09-M28: reports a provider error answer with its reason instead of No web results", async () => {
    const errorBody = JSON.stringify({ error: { message: "quota exceeded" } });
    const tool = createWebSearchTool(baseConfig({ fetcher: stubFetcher({ text: errorBody }) }));
    await expect(run(tool, { query: "x" })).rejects.toThrow(/web_search failed via tavily: quota exceeded/);
  });

  it("U4 #14: parallel searches run one at a time per provider, so Brave never sees three at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const fetcher: WebFetcher = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // A provider rate limit: a second concurrent call is refused.
      const status = inFlight > 1 ? 429 : 200;
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { status, headers: {}, text: JSON.stringify({ web: { results: [{ title: "R", url: "https://r.example", description: "d" }] } }) };
    };
    const tool = createWebSearchTool(baseConfig({ provider: "brave", apiKey: "k", fetcher, retryDelaysMs: [] }));
    const results = await Promise.all(["a", "b", "c"].map((query) => run(tool, { query })));
    expect(results.map((result) => result.details.count)).toEqual([1, 1, 1]);
    expect(peak).toBe(1);
  });

  it("a queued web_search rejects on abort instead of waiting for the hung search", async () => {
    let releaseFirst: ((response: WebHttpResponse) => void) | undefined;
    let calls = 0;
    const fetcher: WebFetcher = async (_request, signal) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<WebHttpResponse>((resolve) => {
          releaseFirst = resolve;
        });
      }
      if (signal?.aborted) throw new Error("Aborted.");
      return { status: 200, text: JSON.stringify({ results: [] }), headers: {} };
    };
    const tool = createWebSearchTool(baseConfig({ fetcher, retryDelaysMs: [] }));
    const first = tool.execute("call-1", { query: "first" } as never);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(calls).toBe(1);
    const controller = new AbortController();
    const second = tool.execute("call-2", { query: "second" } as never, controller.signal);
    const secondOutcome = second.then(
      () => "resolved",
      (error: unknown) => `rejected:${error instanceof Error ? error.message : String(error)}`,
    );
    controller.abort();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    try {
      const outcome = await Promise.race([secondOutcome, Promise.resolve("pending")]);
      expect(outcome).toBe("rejected:Aborted.");
    } finally {
      releaseFirst?.({ status: 200, text: JSON.stringify({ results: [] }), headers: {} });
      await Promise.allSettled([first, second]);
    }
    expect(calls).toBe(1);
  });

  it("U4 #14: retries a 429 with backoff and returns the result", async () => {
    const statuses = [429, 503, 200];
    let calls = 0;
    const fetcher: WebFetcher = async () => {
      const status = statuses[calls] ?? 200;
      calls += 1;
      const headers: Record<string, string> = status === 429 ? { "retry-after": "0" } : {};
      return { status, headers, text: JSON.stringify({ results: [{ title: "T", url: "https://t.example", content: "c" }] }) };
    };
    const tool = createWebSearchTool(baseConfig({ fetcher, retryDelaysMs: [1, 1, 1] }));
    const { details } = await run(tool, { query: "retry me" });
    expect(calls).toBe(3);
    expect(details.count).toBe(1);
  });

  it("retries a network error for a GET provider like every other outbound request (one retry engine, #595)", async () => {
    const statuses = [0, 200];
    let calls = 0;
    const fetcher: WebFetcher = async () => {
      const status = statuses[calls] ?? 200;
      calls += 1;
      return status === 0
        ? { status, headers: {}, text: "net::ERR_CONNECTION_RESET" }
        : { status, headers: {}, text: JSON.stringify({ results: [{ title: "T", url: "https://t.example", content: "c" }] }) };
    };
    const tool = createWebSearchTool(
      baseConfig({ provider: "searxng", apiKey: "", searxngUrl: "https://searx.example", fetcher }),
    );
    const { details } = await run(tool, { query: "flaky network" });
    expect(calls).toBe(2);
    expect(details.count).toBe(1);
  });

  it("does not replay a paid Tavily POST after a lost response (status 0 or 408)", async () => {
    for (const lostStatus of [0, 408]) {
      let calls = 0;
      const fetcher: WebFetcher = async () => {
        calls += 1;
        return calls === 1
          ? { status: lostStatus, headers: {}, text: lostStatus === 0 ? "net::ERR_CONNECTION_RESET" : "Request Timeout" }
          : { status: 200, headers: {}, text: JSON.stringify({ results: [{ title: "T", url: "https://t.example", content: "c" }] }) };
      };
      const tool = createWebSearchTool(baseConfig({ fetcher, retryDelaysMs: [0, 0, 0] }));
      let error: unknown;
      try {
        await run(tool, { query: "lost response" });
      } catch (caught) {
        error = caught;
      }
      expect(calls).toBe(1);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/network error|ERR_CONNECTION_RESET|web_search failed/);
    }
  });

  it("sends nothing again after Stop on a zero Retry-After wait", async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetcher: WebFetcher = async (): Promise<WebHttpResponse> => {
      calls += 1;
      controller.abort();
      return calls === 1
        ? { status: 429, headers: { "Retry-After": "0" }, text: "slow down" }
        : { status: 200, headers: {}, text: JSON.stringify({ results: [{ title: "T", url: "https://t.example", content: "c" }] }) };
    };
    const tool = createWebSearchTool(baseConfig({ fetcher, retryDelaysMs: [1_000, 1_000, 1_000] }));
    let error: unknown;
    try {
      await tool.execute("call-stop", { query: "stop during wait" } as never, controller.signal);
    } catch (caught) {
      error = caught;
    }
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Aborted/);
  });

  it("does not retry a permanent error", async () => {
    let calls = 0;
    const fetcher: WebFetcher = async () => {
      calls += 1;
      return { status: 401, headers: {}, text: "bad key" };
    };
    const tool = createWebSearchTool(baseConfig({ fetcher }));
    await expect(run(tool, { query: "x" })).rejects.toThrow(/HTTP 401/);
    expect(calls).toBe(1);
  });

  it("U4 #14: snippets and titles are plain text (no <strong>, entities decoded)", async () => {
    const fetcher = stubFetcher({
      text: JSON.stringify({ web: { results: [{ title: "Tom &amp; <strong>Jerry</strong>", url: "https://x.example", description: "The <strong>best</strong> &sect; 3 &mdash; cats" }] } }),
    });
    const tool = createWebSearchTool(baseConfig({ provider: "brave", apiKey: "k", fetcher }));
    const { text } = await run(tool, { query: "cats" });
    expect(text).toContain("Tom & Jerry");
    expect(text).toContain("The best § 3 — cats");
    expect(text).not.toContain("<strong>");
  });

  it("a web_search send times out and aborts the fetcher signal when the provider stalls", async () => {
    let seenSignal: AbortSignal | undefined;
    const fetcher: WebFetcher = async (_request, signal) => {
      seenSignal = signal;
      return new Promise<WebHttpResponse>(() => undefined);
    };
    const tool = createWebSearchTool(
      baseConfig({ provider: "brave", apiKey: "k", fetcher, retryDelaysMs: [], timeoutMs: 20 }),
    );
    const outcome = tool.execute("call-timeout", { query: "stall" } as never).then(
      () => "resolved",
      (error: unknown) => `rejected:${error instanceof Error ? error.message : String(error)}`,
    );
    const settled = await Promise.race([
      outcome,
      new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 2_000)),
    ]);
    expect(settled).toMatch(/^rejected:.*timed out/);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(true);
  });
});

describe("plainTextFromHtml leaves no markup", () => {
  it("drops encoded and nested tags, keeps entities as text", () => {
    expect(plainTextFromHtml("&lt;img src=x onerror=alert(1)&gt;hi")).toBe("hi");
    expect(plainTextFromHtml("<scr<b>ipt>alert(1)</script> ok")).not.toMatch(/<\s*script/i);
    expect(plainTextFromHtml("<strong>Tom &amp; Jerry</strong> &sect;2, a &lt; b")).toBe("Tom & Jerry §2, a < b");
  });
});

describe("script data for web_search and current_time", () => {
  it("gives a script the parsed search results", async () => {
    const fetcher = stubFetcher({ text: JSON.stringify({ results: [{ title: "First", url: "https://a.example/1", content: "one" }] }) });
    const result = await createWebSearchTool(baseConfig({ fetcher })).execute("call-1", { query: "q" } as never);
    expect(scriptDataOf(result)).toEqual({ query: "q", results: [{ title: "First", url: "https://a.example/1", snippet: "one" }] });
  });

  it("gives a script the clock fields", async () => {
    const result = await createCurrentTimeTool(() => new Date(2026, 11, 18, 9, 30, 0)).execute("call-1", {} as never);
    expect(scriptDataOf(result)).toMatchObject({ date: "2026-12-18", time: "09:30:00", weekday: "Friday", iso: expect.stringMatching(/^2026-12-18T09:30:00[+-]\d\d:\d\d$/) });
  });
});
