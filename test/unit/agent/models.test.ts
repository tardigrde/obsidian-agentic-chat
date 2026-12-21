import { describe, expect, it } from "vitest";
import {
  agentThinkingLevel,
  apiFormatFromBaseUrl,
  buildModel,
  clampThinkingChoice,
  formatContextWindow,
  healApiFormat,
  listOpenAICompatibleModels,
  listOpenRouterModels,
  ModelListError,
  normalizeOpenAICompatibleApiBaseUrl,
  thinkingChoiceLabel,
  thinkingChoices,
  type AgentModel,
  type ModelConfig,
} from "../../../src/llm/models";
import { NO_API_KEY_PLACEHOLDER } from "../../../src/constants";
import { clearPricingCacheForTests, seedPricingCacheForTests, type CompactModelInfo } from "../../../src/llm/pricing-cache";

function catalogRow(id: string, overrides: Partial<CompactModelInfo> = {}): CompactModelInfo {
  return { id, n: id, c: 128_000, m: 16_384, pi: 0, po: 0, pr: 0, pw: 0, t: 1, re: 1, tlm: null, ...overrides };
}

const PRIVACY = { denyDataCollection: true, requireZDR: true, allowFallbacks: false };

function config(overrides: Partial<ModelConfig>): ModelConfig {
  return {
    provider: "openrouter",
    modelId: "anthropic/claude-sonnet-4",
    privacy: PRIVACY,
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: "chat-completions",
    ...overrides,
  };
}

/** The compat fields tests read, whichever API the model speaks. */
function compatOf(model: AgentModel): {
  openRouterRouting?: { allow_fallbacks: boolean; data_collection?: string; zdr?: boolean };
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  supportsDeveloperRole?: boolean;
  supportsMaxOutputTokens?: boolean;
} {
  return (model.compat ?? {}) as ReturnType<typeof compatOf>;
}

describe("buildModel — OpenRouter", () => {
  it("injects privacy routing into the model compat options", () => {
    const model = buildModel(config({}));
    expect(model.api).toBe("openai-completions");
    expect(model.provider).toBe("openrouter");
    expect(compatOf(model).openRouterRouting).toEqual({
      allow_fallbacks: false,
      data_collection: "deny",
      zdr: true,
    });
  });

  it("omits deny/zdr when the privacy toggles are off", () => {
    const model = buildModel(config({ privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true } }));
    expect(compatOf(model).openRouterRouting).toEqual({ allow_fallbacks: true });
  });

  it("starts at zero cost until the live pricing cache is populated", () => {
    const model = buildModel(config({}));
    // The static catalog is stubbed out; pricing is fetched lazily from
    // OpenRouter and stored in a local cache file. Until that first fetch
    // the model carries $0, which the UI signals with $?.
    expect(model.cost.input).toBe(0);
  });

  it("U3 #8 / U4 #6: image input unless the catalog says text-only; unknown models allow images", () => {
    const base = { n: "m", c: 1000, m: 100, pi: 0, po: 0, pr: 0, pw: 0, t: 1 as const, re: 0 as const, tlm: null };
    seedPricingCacheForTests({
      "deepseek/deepseek-v4.1-flash-1017": { id: "deepseek/deepseek-v4.1-flash-1017", ...base, im: 1 },
      "deepseek/deepseek-v4-pro": { id: "deepseek/deepseek-v4-pro", ...base, im: 0 },
    } as Parameters<typeof seedPricingCacheForTests>[0]);
    try {
      expect(buildModel(config({ modelId: "deepseek/deepseek-v4.1-flash-1017" })).input).toEqual(["text", "image"]);
      expect(buildModel(config({ modelId: "deepseek/deepseek-v4-pro" })).input).toEqual(["text"]);
      // Unknown is not "text only": the provider answers if it cannot read images.
      expect(buildModel(config({ modelId: "made-up/model" })).input).toEqual(["text", "image"]);
      expect(
        buildModel(config({ provider: "openai-compatible", modelId: "deepseek-v4.1-flash-1017" })).input,
      ).toEqual(["text", "image"]);
    } finally {
      clearPricingCacheForTests();
    }
  });

  it("an openai-compatible bare id takes the price of exactly that model, never of a longer id that contains it", () => {
    const base = { c: 1000, m: 100, pr: 0, pw: 0, t: 1 as const, re: 0 as const, tlm: null, im: 1 as const };
    const mini = { id: "openai/gpt-4o-mini", n: "mini", ...base, pi: 0.15, po: 0.6 };
    const full = { id: "openai/gpt-4o", n: "full", ...base, pi: 2.5, po: 10 };
    const compat = (modelId: string) => buildModel(config({ provider: "openai-compatible", modelId }));
    try {
      seedPricingCacheForTests({ [mini.id]: mini } as Parameters<typeof seedPricingCacheForTests>[0]);
      expect(compat("gpt-4o").cost.input).toBe(0);
      seedPricingCacheForTests({ [mini.id]: mini, [full.id]: full } as Parameters<typeof seedPricingCacheForTests>[0]);
      expect(compat("gpt-4o").cost.input).toBe(2.5);
      expect(compat("gpt-4o-mini").cost.input).toBe(0.15);
    } finally {
      clearPricingCacheForTests();
    }
  });

  it("synthesizes a model for ids missing from the catalog", () => {
    const model = buildModel(config({ modelId: "made-up/model" }));
    expect(model.baseUrl).toContain("openrouter.ai/api/v1");
    expect(model.cost.input).toBe(0);
    expect(compatOf(model).openRouterRouting?.data_collection).toBe("deny");
  });
});

describe("formatContextWindow", () => {
  it("renders millions with an M suffix", () => {
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(2_000_000)).toBe("2M");
    expect(formatContextWindow(1_500_000)).toBe("1.5M");
  });

  it("renders thousands with a k suffix", () => {
    expect(formatContextWindow(128_000)).toBe("128k");
    expect(formatContextWindow(8_192)).toBe("8k");
  });

  it("returns an empty string for unknown sizes", () => {
    expect(formatContextWindow(null)).toBe("");
    expect(formatContextWindow(0)).toBe("");
    expect(formatContextWindow(undefined)).toBe("");
  });
});

describe("thinkingChoices", () => {
  it("offers only off for a model the catalog says does not reason", () => {
    seedPricingCacheForTests({ "openai/gpt-4o-mini": catalogRow("openai/gpt-4o-mini", { re: 0 }) });
    expect(thinkingChoices(config({ modelId: "openai/gpt-4o-mini" }))).toEqual(["off"]);
    clearPricingCacheForTests();
  });

  it("offers default, off, and the whole ladder on OpenRouter when the catalog lists no levels", () => {
    clearPricingCacheForTests();
    expect(thinkingChoices(config({}))).toEqual(["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  it("offers exactly the catalog's levels, including max, and off only where none is listed", () => {
    seedPricingCacheForTests({
      "deepseek/deepseek-v4.1-flash": catalogRow("deepseek/deepseek-v4.1-flash", { re: 1, tlm: { off: "none", low: "low", high: "high", max: "max" } as never }),
    });
    expect(thinkingChoices(config({ modelId: "deepseek/deepseek-v4.1-flash" }))).toEqual(["default", "off", "low", "high", "max"]);
    clearPricingCacheForTests();
  });

  it("offers default and low/medium/high for an unknown gateway model, and no off", () => {
    clearPricingCacheForTests();
    expect(thinkingChoices(config({ provider: "openai-compatible", modelId: "my-custom" }))).toEqual(["default", "low", "medium", "high"]);
    expect(thinkingChoices(config({ provider: "ollama", modelId: "qwen3" }))).toEqual(["default", "low", "medium", "high"]);
  });
});

describe("thinkingChoiceLabel", () => {
  it("labels the default choice with the catalog default_effort (#593 B10)", () => {
    seedPricingCacheForTests({
      "vendor/catalog-default": catalogRow("vendor/catalog-default", { re: 1, tlm: { off: "none", low: "low", high: "high" } as never, de: "High" }),
    });
    expect(thinkingChoiceLabel(config({ modelId: "vendor/catalog-default" }), "default")).toBe("default (high)");
    clearPricingCacheForTests();
  });

  it("does not label a catalog default_effort that is not an offered level (#593 B10)", () => {
    seedPricingCacheForTests({
      "vendor/catalog-default": catalogRow("vendor/catalog-default", { re: 1, tlm: { off: "none", low: "low", high: "high" } as never, de: "max" }),
    });
    expect(thinkingChoiceLabel(config({ modelId: "vendor/catalog-default" }), "default")).toBe("default");
    clearPricingCacheForTests();
  });

  it("ignores a cached default that is not a string, or is the off word (#593 B10)", () => {
    // A hand-edited cache file can hold a non-string de; the label path must not throw.
    seedPricingCacheForTests({
      "vendor/catalog-default": catalogRow("vendor/catalog-default", { re: 1, tlm: { off: "none", low: "low", high: "high" } as never, de: 5 as never }),
    });
    expect(thinkingChoiceLabel(config({ modelId: "vendor/catalog-default" }), "default")).toBe("default");
    clearPricingCacheForTests();

    seedPricingCacheForTests({
      "vendor/catalog-default": catalogRow("vendor/catalog-default", { re: 1, tlm: { off: "none", low: "low", high: "high" } as never, de: "none" }),
    });
    expect(thinkingChoiceLabel(config({ modelId: "vendor/catalog-default" }), "default")).toBe("default");
    clearPricingCacheForTests();
  });
});

describe("buildModel thinking map", () => {
  it("default sends no effort: off maps to null, so no field names one", () => {
    clearPricingCacheForTests();
    const model = buildModel(config({ provider: "openai-compatible", modelId: "my-custom" }), "default");
    expect(model.reasoning).toBe(true);
    expect(model.thinkingLevelMap).toMatchObject({ off: null, low: "low", medium: "medium", high: "high", minimal: null, xhigh: null, max: null });
    expect(compatOf(model).supportsReasoningEffort).toBe(true);
  });

  it("sends the word the catalog lists for a level, not our level name (OpenRouter \"High\")", () => {
    seedPricingCacheForTests({
      "vendor/mixed-case": catalogRow("vendor/mixed-case", { re: 1, tlm: { off: "disabled", low: "low", high: "High" } as never }),
    });
    const model = buildModel(config({ modelId: "vendor/mixed-case" }), "high");
    expect(model.thinkingLevelMap).toMatchObject({ low: "low", high: "High", off: null });
    // The disable word the source lists, not our "none".
    expect(buildModel(config({ modelId: "vendor/mixed-case" }), "off").thinkingLevelMap?.off).toBe("disabled");
    clearPricingCacheForTests();
  });

  it("off sends the disable value only where the model can turn reasoning off", () => {
    clearPricingCacheForTests();
    expect(buildModel(config({}), "off").thinkingLevelMap?.off).toBe("none");
    expect(buildModel(config({}), "default").thinkingLevelMap?.off).toBeNull();
  });
});

describe("clampThinkingChoice", () => {
  const offered = ["default", "off", "low", "high"] as const;

  it("returns the choice when the model offers it", () => {
    expect(clampThinkingChoice("high", [...offered])).toBe("high");
    expect(clampThinkingChoice("off", [...offered])).toBe("off");
  });

  it("clamps a level down to the nearest offered level", () => {
    expect(clampThinkingChoice("xhigh", [...offered])).toBe("high");
    expect(clampThinkingChoice("medium", [...offered])).toBe("low");
  });

  it("falls back to default when nothing at or below is offered, or off is not offered", () => {
    expect(clampThinkingChoice("minimal", [...offered])).toBe("default");
    expect(clampThinkingChoice("off", ["default", "low"])).toBe("default");
  });

  it("resolves off for a model that does not reason", () => {
    expect(clampThinkingChoice("xhigh", ["off"])).toBe("off");
    expect(clampThinkingChoice("default", ["off"])).toBe("off");
  });

  it("runs the agent loop at off for both default and off", () => {
    expect(agentThinkingLevel("default")).toBe("off");
    expect(agentThinkingLevel("off")).toBe("off");
    expect(agentThinkingLevel("high")).toBe("high");
  });
});

describe("the no-key placeholder never becomes an Authorization header", () => {
  it("a model listing for a local server without a key sends no Authorization header", async () => {
    let sent: Record<string, string> | undefined;
    const fetcher = async (request: { headers?: Record<string, string> }) => {
      sent = request.headers;
      return { status: 200, text: JSON.stringify({ data: [{ id: "local-model" }] }), headers: {} };
    };
    const base = { baseUrl: "http://192.168.1.5:8000/v1", apiFormat: "chat-completions" as const, fetcher: fetcher as never };
    await listOpenAICompatibleModels(NO_API_KEY_PLACEHOLDER, base);
    expect(sent ?? {}).not.toHaveProperty("Authorization");

    await listOpenAICompatibleModels("real-key", base);
    expect(sent).toMatchObject({ Authorization: "Bearer real-key" });
  });
});

describe("a caller abort ends a model listing", () => {
  it("rejects with the cancelled error (408) when the caller signal aborts a hanging fetch", async () => {
    const controller = new AbortController();
    const pending = listOpenRouterModels("key", { fetcher: () => new Promise(() => undefined), signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "ModelListError", status: 408, message: "Listing models was cancelled." });
  });
});

describe("listOpenRouterModels", () => {
  function fakeFetch(captured: { url?: string }): typeof fetch {
    return (async (url: string) => {
      captured.url = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: "moonshotai/kimi-k2.6",
              name: "Kimi K2.6",
              context_length: 200_000,
              supported_parameters: ["tools"],
              reasoning: { supported_efforts: ["high", "medium", "low"] },
            },
          ],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
  }

  it("requests the ZDR-filtered catalog when zdr is set", async () => {
    const captured: { url?: string } = {};
    const models = await listOpenRouterModels("key", { fetchImpl: fakeFetch(captured), zdr: true });
    expect(captured.url).toContain("/models?zdr=true");
    expect(models[0]).toMatchObject({
      id: "moonshotai/kimi-k2.6",
      supportsTools: true,
      supportsReasoning: true,
      contextLength: 200_000,
    });
  });

  it("requests the full catalog when zdr is off", async () => {
    const captured: { url?: string } = {};
    await listOpenRouterModels("key", { fetchImpl: fakeFetch(captured) });
    expect(captured.url).toMatch(/\/models$/);
    expect(captured.url).not.toContain("zdr");
  });

  it("filters by data_collection=deny when denyDataCollection is set", async () => {
    const captured: { url?: string } = {};
    await listOpenRouterModels("key", { fetchImpl: fakeFetch(captured), denyDataCollection: true });
    expect(captured.url).toContain("data_collection=deny");
  });

  it("combines zdr and data_collection filters", async () => {
    const captured: { url?: string } = {};
    await listOpenRouterModels("key", { fetchImpl: fakeFetch(captured), zdr: true, denyDataCollection: true });
    expect(captured.url).toContain("zdr=true");
    expect(captured.url).toContain("data_collection=deny");
  });

  it("wraps a malformed JSON body in a ModelListError instead of throwing raw", async () => {
    const badFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        },
      }) as unknown as Response) as unknown as typeof fetch;
    await expect(listOpenRouterModels("key", { fetchImpl: badFetch })).rejects.toBeInstanceOf(ModelListError);
  });

  it("recognizes plain AbortError objects as timeouts", async () => {
    const abortingFetch = (async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }) as unknown as typeof fetch;
    await expect(listOpenRouterModels("key", { fetchImpl: abortingFetch })).rejects.toMatchObject({
      name: "ModelListError",
      status: 408,
    });
  });

  it("returns an empty list when the body is JSON null", async () => {
    const nullFetch = (async () =>
      ({ ok: true, status: 200, json: async () => null }) as unknown as Response) as unknown as typeof fetch;
    await expect(listOpenRouterModels("key", { fetchImpl: nullFetch })).resolves.toEqual([]);
  });

  it("supports a WebFetcher directly and wraps status-0 network errors", async () => {
    const models = await listOpenRouterModels("key", {
      fetcher: async () => ({
        status: 200,
        text: JSON.stringify({ data: [{ id: "openai/gpt-5", name: "GPT-5", context_length: 128_000 }] }),
        headers: {},
      }),
    });
    expect(models[0]?.id).toBe("openai/gpt-5");

    await expect(
      listOpenRouterModels("key", {
        fetcher: async () => ({ status: 0, text: "connection refused", headers: {} }),
      }),
    ).rejects.toMatchObject({ name: "ModelListError", message: "Failed to list models: connection refused" });
  });
});

describe("listOpenAICompatibleModels", () => {
  it("lists models from the configured OpenAI-compatible base URL", async () => {
    const captured: { url?: string } = {};
    const models = await listOpenAICompatibleModels("key", {
      baseUrl: "https://llm.example/api/",
      apiFormat: "chat-completions",
      fetchImpl: (async (url: string) => {
        captured.url = String(url);
        return {
          status: 200,
          json: async () => ({
            data: [
              {
                id: "WARN-GLOBAL_kimi-k2.6",
                name: "Kimi K2.6",
                context_length: 200_000,
                supported_parameters: ["tools"],
                supports_reasoning: true,
              },
            ],
          }),
        } as unknown as Response;
      }) as unknown as typeof fetch,
    });

    expect(captured.url).toBe("https://llm.example/api/models");
    expect(models[0]).toMatchObject({
      id: "WARN-GLOBAL_kimi-k2.6",
      name: "Kimi K2.6",
      contextLength: 200_000,
      supportsTools: true,
      supportsReasoning: true,
    });
  });

  it("derives /models from a full chat-completions URL", async () => {
    const captured: { url?: string } = {};
    await listOpenAICompatibleModels("key", {
      baseUrl: "https://llm.example/api/chat/completions",
      apiFormat: "chat-completions",
      fetchImpl: (async (url: string) => {
        captured.url = String(url);
        return { status: 200, json: async () => ({ data: [] }) } as unknown as Response;
      }) as unknown as typeof fetch,
    });

    expect(captured.url).toBe("https://llm.example/api/models");
  });

  it("lists models before the query of a pasted endpoint URL that carries one (#625 agent review)", async () => {
    const captured: { url?: string } = {};
    await listOpenAICompatibleModels("key", {
      baseUrl: "https://host.example/v1/responses?api-version=2025-01-01",
      apiFormat: "responses",
      fetchImpl: (async (url: string) => {
        captured.url = String(url);
        return { status: 200, json: async () => ({ data: [] }) } as unknown as Response;
      }) as unknown as typeof fetch,
    });

    expect(captured.url).toBe("https://host.example/v1/models?api-version=2025-01-01");
  });

  it("lists models from the root of a pasted /responses endpoint (#587 S9)", async () => {
    const captured: { url?: string } = {};
    await listOpenAICompatibleModels("key", {
      baseUrl: "https://api.meta.ai/v1/responses",
      apiFormat: "responses",
      fetchImpl: (async (url: string) => {
        captured.url = String(url);
        return { status: 200, json: async () => ({ data: [] }) } as unknown as Response;
      }) as unknown as typeof fetch,
    });

    expect(captured.url).toBe("https://api.meta.ai/v1/models");
  });

  it("treats a bare gateway root as an OpenWebUI API root", async () => {
    const captured: { url?: string } = {};
    await listOpenAICompatibleModels("key", {
      baseUrl: "https://openwebui.example.com/",
      apiFormat: "chat-completions",
      fetchImpl: (async (url: string) => {
        captured.url = String(url);
        return { status: 200, json: async () => ({ data: [] }) } as unknown as Response;
      }) as unknown as typeof fetch,
    });

    expect(captured.url).toBe("https://openwebui.example.com/api/models");
  });
});

describe("buildModel — Ollama", () => {
  it("targets the local OpenAI-compatible endpoint at zero cost", () => {
    const model = buildModel(config({ provider: "ollama", modelId: "llama3.1", ollamaBaseUrl: "http://localhost:11434/" }));
    expect(model.provider).toBe("ollama");
    expect(model.baseUrl).toBe("http://localhost:11434/v1");
    expect(model.cost.input).toBe(0);
    expect(compatOf(model).openRouterRouting).toBeUndefined();
  });
});

describe("buildModel — OpenAI-compatible", () => {
  it("targets the configured chat-completions base URL without OpenRouter routing", () => {
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "qwen2.5-coder",
        openaiCompatibleBaseUrl: "http://localhost:3000/api/",
      }),
    );
    expect(model.provider).toBe("openai-compatible");
    expect(model.baseUrl).toBe("http://localhost:3000/api");
    expect(model.cost.input).toBe(0);
    expect(compatOf(model).openRouterRouting).toBeUndefined();
    // Usage arrives in the stream's last chunk; the request asks for it.
    expect(compatOf(model).supportsUsageInStreaming).toBe(true);
  });

  it("normalizes a bare OpenWebUI root to its API base", () => {
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "WARN-GLOBAL_kimi-k2.6",
        openaiCompatibleBaseUrl: "https://openwebui.example.com/",
      }),
    );

    expect(model.baseUrl).toBe("https://openwebui.example.com/api");
  });

  it("falls back to an unknown context window (0) when nothing is resolved", () => {
    clearPricingCacheForTests();
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "local/qwen2.5-coder",
        openaiCompatibleBaseUrl: "http://localhost:3000/api",
      }),
    );

    expect(model.contextWindow).toBe(0);
    // An unknown window stays 0 (no guessed 128k); an unknown output cap sends none.
    expect(model.maxTokens).toBe(0);
  });

  it("uses the explicit context-window override when set", () => {
    clearPricingCacheForTests();
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "local/qwen2.5-coder",
        openaiCompatibleBaseUrl: "http://localhost:3000/api",
        openaiCompatibleContextWindow: 32_000,
      }),
    );

    expect(model.contextWindow).toBe(32_000);
  });

  it("resolves the context window from the OpenRouter catalog by exact or unambiguous suffix match", () => {
    seedPricingCacheForTests({
      "deepseek/deepseek-v4-flash-0731": {
        id: "deepseek/deepseek-v4-flash-0731",
        n: "DeepSeek V4 Flash 0731",
        c: 1_048_576,
        m: 384_000,
        pi: 0,
        po: 0,
        pr: 0,
        pw: 0,
        t: 1,
        re: 0,
        tlm: null,
      },
      "openai/gpt-4o": {
        id: "openai/gpt-4o",
        n: "GPT-4o",
        c: 128_000,
        m: 16_384,
        pi: 0,
        po: 0,
        pr: 0,
        pw: 0,
        t: 1,
        re: 0,
        tlm: null,
      },
    });

    // Exact match.
    expect(
      buildModel(
        config({
          provider: "openai-compatible",
          modelId: "deepseek/deepseek-v4-flash-0731",
          openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1",
        }),
      ).contextWindow,
    ).toBe(1_048_576);

    // Unambiguous bare-slug suffix match.
    expect(
      buildModel(
        config({
          provider: "openai-compatible",
          modelId: "gpt-4o",
          openaiCompatibleBaseUrl: "http://localhost:3000/api",
        }),
      ).contextWindow,
    ).toBe(128_000);

    // Unknown model id → unknown context window (0), never the guessed 128k.
    expect(
      buildModel(
        config({
          provider: "openai-compatible",
          modelId: "not/on/openrouter",
          openaiCompatibleBaseUrl: "http://localhost:3000/api",
        }),
      ).contextWindow,
    ).toBe(0);

    clearPricingCacheForTests();
  });
});

describe("API format heal and base URL suffix (#587 S1-S2)", () => {
  it("heals only the two API formats", () => {
    expect(healApiFormat("responses")).toBe("responses");
    expect(healApiFormat("chat-completions")).toBe("chat-completions");
    expect(healApiFormat("foo")).toBe("chat-completions");
    expect(healApiFormat(42)).toBe("chat-completions");
    expect(healApiFormat(undefined)).toBe("chat-completions");
  });

  it("names the format a pasted endpoint carries, and none for a plain root", () => {
    expect(apiFormatFromBaseUrl("https://api.meta.ai/v1/responses")).toBe("responses");
    expect(apiFormatFromBaseUrl("https://api.meta.ai/v1/responses/")).toBe("responses");
    expect(apiFormatFromBaseUrl("https://api.meta.ai/v1/Responses")).toBe("responses");
    expect(apiFormatFromBaseUrl("https://llm.example/v1/chat/completions")).toBe("chat-completions");
    expect(apiFormatFromBaseUrl("https://llm.example/v1/chat/completions/")).toBe("chat-completions");
    expect(apiFormatFromBaseUrl("https://llm.example/v1")).toBeUndefined();
    expect(apiFormatFromBaseUrl("https://llm.example/v1/responses-extra")).toBeUndefined();
    expect(apiFormatFromBaseUrl("")).toBeUndefined();
  });

  it("reads only the pathname: a query names nothing, a real query on an endpoint still counts", () => {
    expect(apiFormatFromBaseUrl("https://host.example/v1/responses?api-version=2025-01-01")).toBe("responses");
    expect(apiFormatFromBaseUrl("https://host.example/v1?next=/responses")).toBeUndefined();
    expect(normalizeOpenAICompatibleApiBaseUrl("https://host.example/v1/responses?api-version=2025-01-01", "chat-completions")).toBe(
      "https://host.example/v1?api-version=2025-01-01",
    );
    expect(normalizeOpenAICompatibleApiBaseUrl("https://host.example/v1?next=/responses", "chat-completions")).toBe("https://host.example/v1?next=/responses");
  });

  it("keeps userinfo from a pasted endpoint URL (#625 review)", () => {
    expect(normalizeOpenAICompatibleApiBaseUrl("https://u:p@h.example/v1/chat/completions", "chat-completions")).toBe("https://u:p@h.example/v1");
    expect(normalizeOpenAICompatibleApiBaseUrl("https://u:p@h.example/v1/responses", "responses")).toBe("https://u:p@h.example/v1");
  });

  it("strips a pasted endpoint suffix and keeps its own root (no /api added)", () => {
    expect(normalizeOpenAICompatibleApiBaseUrl("https://api.meta.ai/v1/responses", "chat-completions")).toBe("https://api.meta.ai/v1");
    expect(normalizeOpenAICompatibleApiBaseUrl("https://api.meta.ai/v1/responses/", "chat-completions")).toBe("https://api.meta.ai/v1");
    expect(normalizeOpenAICompatibleApiBaseUrl("https://api.meta.ai/v1/Responses", "chat-completions")).toBe("https://api.meta.ai/v1");
    expect(normalizeOpenAICompatibleApiBaseUrl("https://host.example/responses", "chat-completions")).toBe("https://host.example");
    expect(normalizeOpenAICompatibleApiBaseUrl("https://host.example/chat/completions", "chat-completions")).toBe("https://host.example");
  });
});

describe("buildModel — OpenAI-compatible Responses format (#587 S6)", () => {
  it("builds an openai-responses model with the Responses compat for a Responses gateway", () => {
    clearPricingCacheForTests();
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "muse-ember-1.1",
        openaiCompatibleBaseUrl: "https://api.meta.ai/v1/responses",
        openaiCompatibleApiFormat: "responses",
      }),
    );
    expect(model.api).toBe("openai-responses");
    expect(model.provider).toBe("openai-compatible");
    expect(model.baseUrl).toBe("https://api.meta.ai/v1");
    // Only the developer-role flag differs from the library defaults.
    expect(compatOf(model)).toEqual({ supportsDeveloperRole: false });
    // Unknown context and price stay unknown, as for a completions gateway.
    expect(model.contextWindow).toBe(0);
    expect(model.maxTokens).toBe(0);
    expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("keeps the completions model unchanged for the chat-completions format", () => {
    clearPricingCacheForTests();
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "my-custom",
        openaiCompatibleBaseUrl: "http://localhost:3000/api",
        openaiCompatibleApiFormat: "chat-completions",
      }),
    );
    expect(model.api).toBe("openai-completions");
    expect(compatOf(model)).toMatchObject({ supportsDeveloperRole: false, supportsUsageInStreaming: true });
  });

  it("keeps a bare root bare for a Responses gateway (no /api rewrite)", () => {
    clearPricingCacheForTests();
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "muse-ember-1.1",
        openaiCompatibleBaseUrl: "https://host.example",
        openaiCompatibleApiFormat: "responses",
      }),
    );
    expect(model.baseUrl).toBe("https://host.example");
    // The model list follows the same root.
    expect(normalizeOpenAICompatibleApiBaseUrl("https://host.example", "responses")).toBe("https://host.example");
    expect(normalizeOpenAICompatibleApiBaseUrl("https://host.example", "chat-completions")).toBe("https://host.example/api");
  });

  it("offers default, low, medium, high and no off for an unknown Responses gateway model", () => {
    clearPricingCacheForTests();
    expect(
      thinkingChoices(
        config({
          provider: "openai-compatible",
          modelId: "muse-ember-1.1",
          openaiCompatibleBaseUrl: "https://api.meta.ai/v1",
          openaiCompatibleApiFormat: "responses",
        }),
      ),
    ).toEqual(["default", "low", "medium", "high"]);
  });

  it("maps Default to no reasoning field on a Responses model (off is null)", () => {
    clearPricingCacheForTests();
    const model = buildModel(
      config({
        provider: "openai-compatible",
        modelId: "muse-ember-1.1",
        openaiCompatibleBaseUrl: "https://api.meta.ai/v1",
        openaiCompatibleApiFormat: "responses",
      }),
      "default",
    );
    expect(model.reasoning).toBe(true);
    expect(model.thinkingLevelMap?.off).toBeNull();
  });
});
