import { fnv1a32 } from "../../../src/utils/hash";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeContext } from "@earendil-works/pi-ai";
import { AgentStreamRuntime, payloadKeysDroppedBy, rejectedFieldIn, withoutRejectedFields } from "../../../src/agent/stream-runtime";
import { classifyError } from "../../../src/agent/error-classifier";
import {
  capabilitiesGeneration,
  configureCapabilityProbe,
  gatewayCapabilities,
  HIT_TTL_MS,
  joinUrlPath,
  markRejectedField,
  MISS_TTL_MS,
  onCapabilitiesChanged,
  refreshCapabilities,
  rejectedFields,
  resetCapabilityStoreForTests,
  serverRoot,
} from "../../../src/llm/capability-store";
import { buildModel, modelCapabilities, resolveTurnModel, thinkingChoices, type ModelConfig } from "../../../src/llm/models";
import { createModelFetch } from "../../../src/llm/openai-compatible-request";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../../../src/tools/web-fetch";

const BASE = "https://llm.example/v1";
const litellmGroups = readFileSync("test/fixtures/capabilities/litellm-model-group-info.json", "utf8");
const litellmModels = readFileSync("test/fixtures/capabilities/litellm-v1-models.json", "utf8");
const litellm400 = readFileSync("test/fixtures/capabilities/litellm-400-reasoning-effort.json", "utf8");
const ollamaShow = readFileSync("test/fixtures/capabilities/ollama-show.json", "utf8");
const done = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

function gatewayConfig(modelId: string, overrides: Partial<ModelConfig> = {}): ModelConfig {
  const { openaiCompatibleApiFormat = "chat-completions", ...rest } = overrides;
  return {
    provider: "openai-compatible",
    modelId,
    privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: BASE,
    openaiCompatibleApiFormat,
    ...rest,
  };
}

/** A LiteLLM proxy that answers the probe paths from recorded bodies and records chat requests. */
function litellmGateway(options: { rejectReasoningEffort?: boolean } = {}) {
  const probes: WebHttpRequest[] = [];
  const chats: WebHttpRequest[] = [];
  const fetcher: WebFetcher = async (request): Promise<WebHttpResponse> => {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/chat/completions")) {
      chats.push(request);
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      if (options.rejectReasoningEffort && "reasoning_effort" in body) return { status: 400, text: litellm400, headers: {} };
      return { status: 200, text: done, headers: { "content-type": "text/event-stream" } };
    }
    probes.push(request);
    if (url.pathname === "/model_group/info") return { status: 200, text: litellmGroups, headers: {} };
    if (url.pathname === "/v1/models") return { status: 200, text: litellmModels, headers: {} };
    return { status: 404, text: "Not Found", headers: {} };
  };
  return { probes, chats, fetcher, body: (index: number) => JSON.parse(chats[index]?.body ?? "{}") as Record<string, unknown> };
}

async function turn(gateway: ReturnType<typeof litellmGateway>, config: ModelConfig, stored: Parameters<typeof resolveTurnModel>[1]) {
  const { model, level } = resolveTurnModel(config, stored);
  const runtime = new AgentStreamRuntime({ getSettings: () => ({ ...DEFAULT_SETTINGS, openaiCompatibleBaseUrl: BASE, openaiCompatibleApiKey: "sk-test" }) });
  const stream = runtime.buildStreamFn()(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
    apiKey: "sk-test",
    fetch: createModelFetch(gateway.fetcher),
    ...(level !== "off" ? { reasoning: level } : {}),
  });
  return (await stream).result();
}

afterEach(() => {
  resetCapabilityStoreForTests();
  clearPricingCacheForTests();
  vi.useRealTimers();
});

describe("a model that lists only on and off (LM Studio)", () => {
  it("offers Default and Off after the probe lands, and no invented levels", async () => {
    const body = readFileSync("test/fixtures/capabilities/lmstudio-models.json", "utf8");
    const fetcher = async (request: { url: string }) => ({ status: request.url.includes("models") ? 200 : 404, text: request.url.includes("models") ? body : "", headers: {} });
    configureCapabilityProbe({ fetcher: () => fetcher as never, apiKey: () => undefined });
    const config = gatewayConfig("deepseek-r1");
    await refreshCapabilities("openai-compatible", BASE, "deepseek-r1");
    expect(thinkingChoices(config)).toEqual(["default", "off"]);
  });
});

describe("reasoning effort on an OpenAI-compatible gateway (LiteLLM)", () => {
  it("offers the levels the gateway lists once the probe lands, and sends the chosen one", async () => {
    const gateway = litellmGateway();
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test" });
    const config = gatewayConfig("gpt-reasoner");

    expect(thinkingChoices(config)).toEqual(["default", "low", "medium", "high"]);
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    expect(thinkingChoices(config)).toEqual(["default", "minimal", "low", "medium", "high"]);

    const message = await turn(gateway, config, "high");
    expect(message.errorMessage).toBeUndefined();
    expect(gateway.body(0)).toMatchObject({ model: "gpt-reasoner", reasoning_effort: "high", max_tokens: 128_000 });
  });

  it("sends no effort for default, so the provider decides", async () => {
    const gateway = litellmGateway();
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test" });
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");

    await turn(gateway, gatewayConfig("gpt-reasoner"), "default");
    expect(gateway.body(0)).not.toHaveProperty("reasoning_effort");
  });

  it("fills the context window and max output from the gateway; the settings override still wins", async () => {
    const gateway = litellmGateway();
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test" });
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");

    expect(resolveTurnModel(gatewayConfig("gpt-reasoner"), "default").model).toMatchObject({ contextWindow: 272_000, maxTokens: 128_000 });
    const overridden = gatewayConfig("gpt-reasoner", { openaiCompatibleContextWindow: 64_000 });
    expect(resolveTurnModel(overridden, "default").model.contextWindow).toBe(64_000);
    expect(modelCapabilities(overridden).sources).toMatchObject({ contextWindow: "settings", levels: "LiteLLM /model_group/info" });
  });

  it("retries once without reasoning_effort when the gateway rejects it, then leaves it out for that model", async () => {
    const gateway = litellmGateway({ rejectReasoningEffort: true });
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test" });
    const config = gatewayConfig("my-custom");

    const first = await turn(gateway, config, "high");
    expect(first.errorMessage).toBeUndefined();
    expect(gateway.chats).toHaveLength(2);
    expect(gateway.body(0)).toHaveProperty("reasoning_effort", "high");
    expect(gateway.body(1)).not.toHaveProperty("reasoning_effort");
    expect(rejectedFields("openai-compatible", BASE, "my-custom", "openai-completions").has("reasoning_effort")).toBe(true);

    await turn(gateway, config, "high");
    expect(gateway.chats).toHaveLength(3);
    expect(gateway.body(2)).not.toHaveProperty("reasoning_effort");
  });
});

describe("the capability probe", () => {
  it("asks only paths on the base URL's own host, with the key", async () => {
    const gateway = litellmGateway();
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test" });
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");

    expect(gateway.probes.map((request) => new URL(request.url).pathname).sort()).toEqual(["/api/v1/models", "/model_group/info", "/props", "/v1/models"]);
    expect(gateway.probes.every((request) => new URL(request.url).host === "llm.example")).toBe(true);
    expect(gateway.probes.every((request) => request.headers?.Authorization === "Bearer sk-test")).toBe(true);
  });

  it("never waits: a read returns what is cached and starts one probe in the background", async () => {
    const gateway = litellmGateway();
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test" });

    expect(gatewayCapabilities("openai-compatible", BASE, "gpt-reasoner")).toBeUndefined();
    expect(gatewayCapabilities("openai-compatible", BASE, "gpt-reasoner")).toBeUndefined();
    await vi.waitFor(() => expect(gatewayCapabilities("openai-compatible", BASE, "gpt-reasoner")?.levels).toEqual(["minimal", "low", "medium", "high"]));
    expect(gateway.probes.filter((request) => request.url.includes("model_group"))).toHaveLength(1);
  });

  it("refetches a hit after a day and a miss after an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const gateway = litellmGateway();
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test" });
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    await refreshCapabilities("openai-compatible", BASE, "not-listed");
    const groupProbes = () => gateway.probes.filter((request) => request.url.includes("model_group")).length;
    expect(groupProbes()).toBe(2);

    vi.setSystemTime(Date.now() + MISS_TTL_MS + 1);
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    await refreshCapabilities("openai-compatible", BASE, "not-listed");
    expect(groupProbes()).toBe(3);

    vi.setSystemTime(Date.now() + HIT_TTL_MS);
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    expect(groupProbes()).toBe(4);
  });

  it("probes again at once when the API key or proxy changes after a miss", async () => {
    const gateway = litellmGateway();
    let key = "sk-wrong";
    let proxy = "";
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => key, proxyUrl: () => proxy });
    const groupProbes = () => gateway.probes.filter((request) => request.url.includes("model_group")).length;

    await refreshCapabilities("openai-compatible", BASE, "not-listed");
    expect(groupProbes()).toBe(1);

    key = "sk-fixed";
    await refreshCapabilities("openai-compatible", BASE, "not-listed");
    expect(groupProbes()).toBe(2);

    proxy = "http://proxy.example:8080";
    await refreshCapabilities("openai-compatible", BASE, "not-listed");
    expect(groupProbes()).toBe(3);
  });

  it("asks Ollama /api/show for the model and keeps a cache file the next start reads", async () => {
    const files = new Map<string, string>();
    const adapter = {
      exists: async (path: string) => files.has(path),
      read: async (path: string) => files.get(path) ?? "",
      write: async (path: string, data: string) => void files.set(path, data),
    };
    const shows: WebHttpRequest[] = [];
    const fetcher: WebFetcher = async (request): Promise<WebHttpResponse> => {
      shows.push(request);
      return { status: 200, text: ollamaShow, headers: {} };
    };
    configureCapabilityProbe({ fetcher: () => fetcher, apiKey: () => undefined, adapter: adapter as never, path: "cache.json" });
    await refreshCapabilities("ollama", "http://localhost:11434", "qwen3");
    expect(shows[0]).toMatchObject({ url: "http://localhost:11434/api/show", method: "POST", body: '{"model":"qwen3"}' });

    resetCapabilityStoreForTests();
    configureCapabilityProbe({ fetcher: () => fetcher, apiKey: () => undefined, adapter: adapter as never, path: "cache.json" });
    await refreshCapabilities("ollama", "http://localhost:11434", "qwen3");
    expect(shows).toHaveLength(1);
    const config = gatewayConfig("qwen3", { provider: "ollama" });
    expect(thinkingChoices(config)).toEqual(["default", "low", "medium", "high"]);
    expect(resolveTurnModel(config, "default").model.contextWindow).toBe(40_960);
  });

  it("repaints once the cache file has loaded, so a restart shows the saved levels without a probe", async () => {
    const files = new Map<string, string>();
    const adapter = {
      exists: async (path: string) => files.has(path),
      read: async (path: string) => files.get(path) ?? "",
      write: async (path: string, data: string) => void files.set(path, data),
    };
    const gateway = litellmGateway();
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test", adapter: adapter as never, path: "cache.json" });
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");

    resetCapabilityStoreForTests();
    const before = capabilitiesGeneration();
    const repaint = vi.fn();
    onCapabilitiesChanged(repaint);
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test", adapter: adapter as never, path: "cache.json" });
    await vi.waitFor(() => expect(repaint).toHaveBeenCalled());
    expect(capabilitiesGeneration()).toBeGreaterThan(before);
    expect(gatewayCapabilities("openai-compatible", BASE, "gpt-reasoner")?.levels).toEqual(["minimal", "low", "medium", "high"]);
  });

  it("keeps a good answer when a later probe only returns empty fields", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const gateway = litellmGateway();
    let trivial = false;
    const fetcher: WebFetcher = async (request) => {
      if (!trivial) return gateway.fetcher(request);
      // A model row with no capability fields: the answer object has keys, all undefined.
      if (new URL(request.url).pathname === "/v1/models") {
        return { status: 200, text: JSON.stringify({ data: [{ id: "gpt-reasoner" }] }), headers: {} };
      }
      return { status: 404, text: "Not Found", headers: {} };
    };
    configureCapabilityProbe({ fetcher: () => fetcher, apiKey: () => "sk-test" });
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    expect(gatewayCapabilities("openai-compatible", BASE, "gpt-reasoner")?.levels).toEqual(["minimal", "low", "medium", "high"]);

    trivial = true;
    vi.setSystemTime(Date.now() + HIT_TTL_MS + 1);
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    expect(gatewayCapabilities("openai-compatible", BASE, "gpt-reasoner")?.levels).toEqual(["minimal", "low", "medium", "high"]);
  });

  it("keeps the last good answer when a later probe gets nothing (offline), and keeps misses off disk", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const files = new Map<string, string>();
    const adapter = {
      exists: async (path: string) => files.has(path),
      read: async (path: string) => files.get(path) ?? "",
      write: async (path: string, data: string) => void files.set(path, data),
    };
    let offline = false;
    const gateway = litellmGateway();
    const fetcher: WebFetcher = async (request) => {
      if (offline) throw new TypeError("Network request failed");
      return gateway.fetcher(request);
    };
    configureCapabilityProbe({ fetcher: () => fetcher, apiKey: () => "sk-test", adapter: adapter as never, path: "cache.json" });
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    await refreshCapabilities("openai-compatible", BASE, "not-listed");
    expect(Object.keys((JSON.parse(files.get("cache.json") ?? "{}") as { entries: object }).entries)).toEqual([
      `openai-compatible|${BASE}|gpt-reasoner`,
    ]);

    offline = true;
    vi.setSystemTime(Date.now() + HIT_TTL_MS + 1);
    await refreshCapabilities("openai-compatible", BASE, "gpt-reasoner");
    expect(gatewayCapabilities("openai-compatible", BASE, "gpt-reasoner")?.levels).toEqual(["minimal", "low", "medium", "high"]);
  });

  it("strips /v1 or /api to find the server root", () => {
    expect(serverRoot("https://llm.example/v1")).toBe("https://llm.example");
    expect(serverRoot("http://localhost:3000/api")).toBe("http://localhost:3000");
    expect(serverRoot("https://llm.example/litellm")).toBe("https://llm.example/litellm");
    // A query on the base stays after the stripped pathname, not lost or glued to the path.
    expect(serverRoot("https://llm.example/v1?api-version=2025-01-01")).toBe("https://llm.example?api-version=2025-01-01");
  });

  it("keeps a slash that ends the query in the server root", () => {
    expect(serverRoot("https://gw.example/custom/v1?redirect=/")).toBe("https://gw.example/custom?redirect=/");
  });

  it("preserves URL userinfo in the server root", () => {
    expect(serverRoot("https://user:pass@gateway.example/v1")).toBe("https://user:pass@gateway.example");
  });

  it("keeps URL userinfo on root-based capability probes", async () => {
    const urls: string[] = [];
    const fetcher: WebFetcher = async (request) => {
      urls.push(request.url);
      return { status: 404, text: "Not Found", headers: {} };
    };
    configureCapabilityProbe({ fetcher: () => fetcher, apiKey: () => undefined });
    await refreshCapabilities("openai-compatible", "https://user:pass@gateway.example/v1", "some-model");
    expect(urls).toContain("https://user:pass@gateway.example/model_group/info?model_group=some-model");
    expect(urls).toContain("https://user:pass@gateway.example/api/v1/models");
    expect(urls).toContain("https://user:pass@gateway.example/props");
  });

  it("joins suffix paths before any base query (#625 agent review)", () => {
    expect(joinUrlPath("https://llm.example/v1?api-version=2025-01-01", "/models")).toBe(
      "https://llm.example/v1/models?api-version=2025-01-01",
    );
    expect(joinUrlPath("https://llm.example/v1?api-version=2025-01-01", "/model_group/info?model_group=m1")).toBe(
      "https://llm.example/v1/model_group/info?api-version=2025-01-01&model_group=m1",
    );
    expect(joinUrlPath("https://llm.example/v1/", "/models")).toBe("https://llm.example/v1/models");
  });
});

describe("capability store isolation (shared per plugin instance, keyed per gateway and model)", () => {
  it("keeps answers and rejected fields apart for tabs on other gateways or models, and stops a closed view's repaint", async () => {
    const levels = readFileSync("test/fixtures/capabilities/litellm-model-group-info.json", "utf8");
    const fetcher: WebFetcher = async (request) =>
      request.url.startsWith("https://a.example/model_group/info")
        ? { status: 200, text: levels, headers: {} }
        : { status: 404, text: "Not Found", headers: {} };
    configureCapabilityProbe({ fetcher: () => fetcher, apiKey: () => undefined });
    const tabA = vi.fn();
    const tabB = vi.fn();
    onCapabilitiesChanged(tabA);
    const closeB = onCapabilitiesChanged(tabB);

    await refreshCapabilities("openai-compatible", "https://a.example/v1", "gpt-reasoner");
    await refreshCapabilities("openai-compatible", "https://b.example/v1", "gpt-reasoner");
    expect(gatewayCapabilities("openai-compatible", "https://a.example/v1", "gpt-reasoner")?.levels).toEqual(["minimal", "low", "medium", "high"]);
    expect(gatewayCapabilities("openai-compatible", "https://b.example/v1", "gpt-reasoner")?.levels).toBeUndefined();

    markRejectedField("openai-compatible", "https://a.example/v1", "gpt-reasoner", "openai-completions", "reasoning_effort");
    expect(rejectedFields("openai-compatible", "https://a.example/v1", "gpt-reasoner", "openai-completions").has("reasoning_effort")).toBe(true);
    expect(rejectedFields("openai-compatible", "https://b.example/v1", "gpt-reasoner", "openai-completions").size).toBe(0);
    expect(rejectedFields("openai-compatible", "https://a.example/v1", "other", "openai-completions").size).toBe(0);

    // Profile-scoped rejection: two custom profiles sharing a URL and model stay isolated.
    markRejectedField("openai-compatible", "https://a.example/v1", "gpt-reasoner", "openai-responses", "reasoning", "p-one");
    expect(rejectedFields("openai-compatible", "https://a.example/v1", "gpt-reasoner", "openai-responses", "p-one").has("reasoning")).toBe(true);
    expect(rejectedFields("openai-compatible", "https://a.example/v1", "gpt-reasoner", "openai-responses", "p-two").size).toBe(0);

    closeB();
    tabA.mockClear();
    tabB.mockClear();
    await refreshCapabilities("openai-compatible", "https://a.example/v1", "other");
    expect(tabA).toHaveBeenCalled();
    expect(tabB).not.toHaveBeenCalled();
  });
});

describe("capability cache file", () => {
  it("ignores a cache file from an older version (its answers had another meaning)", async () => {
    const gateway = litellmGateway();
    const stale = { version: 2, entries: { [`openai-compatible|${BASE}|deepseek-r1`]: { fetchedAt: Date.now(), found: true, capabilities: { reasoning: "yes", levels: ["high"], sources: { reasoning: "old", levels: "old" } } } } };
    const adapter = { exists: async () => true, read: async () => JSON.stringify(stale), write: async () => {} };
    configureCapabilityProbe({ fetcher: () => ({ ...gateway.fetcher }) as never, apiKey: () => "sk-test", adapter: adapter as never, path: "cache.json" });
    await refreshCapabilities("openai-compatible", BASE, "deepseek-r1");
    expect(thinkingChoices(gatewayConfig("deepseek-r1"))).not.toEqual(["default", "high"]);
  });

  it("re-probes a version 3 cache file (1.2.0 answers kept the pre-#612 meaning)", async () => {
    const v3 = JSON.stringify({
      version: 3,
      entries: {
        [`openai-compatible|${BASE}|reasoner`]: {
          fetchedAt: Date.now(),
          found: true,
          // The fingerprint of "no key, no proxy": only the file version can reject this entry.
          env: fnv1a32(" "),
          capabilities: { reasoning: "no", sources: { reasoning: "LM Studio /api/v1/models" } },
        },
      },
    });
    const adapter = { exists: async () => true, read: async () => v3, write: async () => undefined };
    let probes = 0;
    const fetcher: WebFetcher = async () => {
      probes += 1;
      return { status: 404, text: "", headers: {} };
    };
    configureCapabilityProbe({ fetcher: () => fetcher, apiKey: () => undefined, adapter: adapter as never, path: "cache.json" });
    const caps = await refreshCapabilities("openai-compatible", BASE, "reasoner");
    expect(probes).toBeGreaterThan(0);
    expect(caps?.reasoning).not.toBe("no");
  });

  it("keeps every answer when two probes finish together and the first write is slow", async () => {
    const gateway = litellmGateway();
    let disk = "";
    let writes = 0;
    const adapter = {
      exists: async () => false,
      read: async () => "",
      write: async (_path: string, data: string) => {
        const slow = (writes += 1) === 1;
        if (slow) await new Promise((resolve) => setTimeout(resolve, 40));
        disk = data;
      },
    };
    configureCapabilityProbe({ fetcher: () => gateway.fetcher, apiKey: () => "sk-test", adapter: adapter as never, path: "cache.json" });
    await Promise.all([
      refreshCapabilities("openai-compatible", BASE, "gpt-reasoner"),
      refreshCapabilities("openai-compatible", BASE, "claude-alias"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(Object.keys(JSON.parse(disk).entries)).toHaveLength(2);
  });
});

describe("rejected reasoning on a Responses gateway (#587 S7)", () => {
  // The Meta 400 measured for `none` on muse-ember-1.1 (issue Facts): it names
  // `reasoning_effort`, not the Responses payload field `reasoning`.
  const META_400 =
    "400 reasoning_effort 'none' is not supported for model 'muse-ember-1.1'. Supported values: [minimal, low, medium, high, xhigh, max]";

  it("drops reasoning and include from a Responses payload, and leaves completions payloads alone", () => {
    const classified = classifyError(new Error(META_400));
    expect(rejectedFieldIn(classified, new Set(), "openai-responses")).toBe("reasoning");
    expect(rejectedFieldIn(classified, new Set(["reasoning"]), "openai-responses")).toBeUndefined();
    expect(rejectedFieldIn(classified, new Set(), "openai-completions")).toBe("reasoning_effort");

    const payload = { model: "muse-ember-1.1", reasoning: { effort: "high" }, include: ["reasoning.encrypted_content"], stream: true };
    expect(withoutRejectedFields(payload, new Set(["reasoning"]), "openai-responses")).toEqual({ model: "muse-ember-1.1", stream: true });
    expect(withoutRejectedFields(payload, new Set(["reasoning_effort"]), "openai-completions")).toEqual(payload);
    expect(payloadKeysDroppedBy("reasoning", "openai-responses")).toEqual(["reasoning", "include"]);
    // A gateway refusing `include` itself names only that field.
    const includeRefused = classifyError(new Error("400 Unrecognized request argument supplied: include"));
    expect(rejectedFieldIn(includeRefused, new Set(), "openai-responses", new Set(["include", "reasoning"]))).toBe("include");
    expect(rejectedFieldIn(includeRefused, new Set(), "openai-responses", new Set(["model", "input"]))).toBeUndefined();
  });

  it("matches case-insensitively, searches the untruncated detail, and only fires for a field actually sent", () => {
    const shouting = classifyError(new Error("400 Reasoning is not supported by this endpoint"));
    expect(rejectedFieldIn(shouting, new Set(), "openai-responses")).toBe("reasoning");

    // The word sits past the 500-char display slice; the detail keeps it matchable.
    const longBody = classifyError(new Error(`400 unsupported value ${"x".repeat(600)} param reasoning`));
    expect(rejectedFieldIn(longBody, new Set(), "openai-responses")).toBe("reasoning");

    // A Default turn sent no reasoning field: a 400 merely mentioning it must not drop it sticky.
    const meta = classifyError(new Error(META_400));
    expect(rejectedFieldIn(meta, new Set(), "openai-responses", new Set(["model", "input", "stream"]))).toBeUndefined();
    expect(rejectedFieldIn(meta, new Set(), "openai-responses", new Set(["model", "reasoning", "include"]))).toBe("reasoning");
  });

  it("keeps a completions rejection away from the Responses model for the same gateway, and back (#587 S7)", () => {
    const responses = gatewayConfig("muse-ember-1.1", { openaiCompatibleApiFormat: "responses" });

    markRejectedField("openai-compatible", BASE, "muse-ember-1.1", "openai-completions", "reasoning_effort");
    expect(buildModel(responses).reasoning).toBe(true);
    expect(thinkingChoices(responses)).toEqual(["default", "low", "medium", "high"]);
    expect(rejectedFields("openai-compatible", BASE, "muse-ember-1.1", "openai-responses").size).toBe(0);

    const generation = capabilitiesGeneration();
    markRejectedField("openai-compatible", BASE, "muse-ember-1.1", "openai-responses", "reasoning");
    // The mark bumps the generation, so a cached thinking-level list cannot go stale.
    expect(capabilitiesGeneration()).toBeGreaterThan(generation);
    expect(buildModel(responses).reasoning).toBe(false);
    expect(thinkingChoices(responses)).toEqual(["off"]);
    // The completions model only loses its effort flag, as before.
    const completions = buildModel(gatewayConfig("muse-ember-1.1"));
    expect(completions.reasoning).toBe(true);
    expect((completions.compat as { supportsReasoningEffort?: boolean } | undefined)?.supportsReasoningEffort).toBe(false);
  });
});
