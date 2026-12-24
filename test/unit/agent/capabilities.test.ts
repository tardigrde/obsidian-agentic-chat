import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  mergeCapabilities,
  parseLiteLLMModelGroup,
  parseLlamaCppProps,
  parseLMStudioModels,
  parseModelList,
  parseOllamaShow,
  readEffortList,
} from "../../../src/llm/capabilities";
import { configureCapabilityProbe, gatewayCapabilities, gatewayModelListed, refreshCapabilities, resetCapabilityStoreForTests } from "../../../src/llm/capability-store";
import { fnv1a32 } from "../../../src/utils/hash";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { NO_API_KEY_PLACEHOLDER } from "../../../src/settings-schema";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(`test/fixtures/capabilities/${name}`, "utf8")) as unknown;
}

describe("LiteLLM /model_group/info (recorded from a real 1.112.2 proxy)", () => {
  const body = fixture("litellm-model-group-info.json");

  it("reads levels, limits, image support, and prices for a reasoning alias", () => {
    expect(parseLiteLLMModelGroup(body, "gpt-reasoner")).toEqual({
      reasoning: "yes",
      levels: ["minimal", "low", "medium", "high"],
      canDisable: false,
      contextWindow: 272_000,
      maxOutput: 128_000,
      image: true,
      price: { input: 0.25, output: 2, cacheRead: 0.03, cacheWrite: 0 },
    });
  });

  it("reads a Claude alias as reasoning with no level list (unknown levels)", () => {
    const answer = parseLiteLLMModelGroup(body, "claude-alias");
    expect(answer?.reasoning).toBe("yes");
    expect(answer?.levels).toBeUndefined();
    expect(answer?.contextWindow).toBe(200_000);
  });

  it("treats a model missing from LiteLLM's cost map (all null) as no data, not as no reasoning", () => {
    expect(parseLiteLLMModelGroup(body, "my-custom")).toEqual({});
  });

  it("reads a known non-reasoning model as no", () => {
    expect(parseLiteLLMModelGroup(body, "plain-chat")?.reasoning).toBe("no");
  });

  it("answers nothing for a model the gateway does not list", () => {
    expect(parseLiteLLMModelGroup(body, "missing")).toBeUndefined();
  });
});

describe("a /models list, parsed by shape", () => {
  it("LiteLLM's plain list gives context and max output", () => {
    expect(parseModelList(fixture("litellm-v1-models.json"), "gpt-reasoner")).toMatchObject({ contextWindow: 272_000, maxOutput: 128_000 });
  });

  it("the OpenRouter shape gives levels, off, the default level, and prices", () => {
    expect(parseModelList(fixture("openrouter-models.json"), "deepseek/deepseek-v4.1-flash-1017")).toMatchObject({
      reasoning: "yes",
      levels: ["low", "high", "max"],
      canDisable: true,
      defaultLevel: "high",
      contextWindow: 1_048_576,
      maxOutput: 384_000,
      image: true,
      price: { input: 0.02, output: 0.2 },
    });
  });

  it("gateway capability prices are never negative or non-finite", () => {
    for (const pricing of [
      { prompt: "-1", completion: "0.000001" },
      { prompt: "0.000001", completion: "1e307" },
    ]) {
      const price = parseModelList({ data: [{ id: "m", pricing }] }, "m")?.price;
      if (price) {
        for (const value of [price.input, price.output, price.cacheRead, price.cacheWrite]) {
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
        }
      }
    }
    // An overflowing price is no price answer, like a non-numeric one.
    expect(parseModelList({ data: [{ id: "m", pricing: { prompt: "0.000001", completion: "1e307" } }] }, "m")?.price).toBeUndefined();
  });

  it("the models.dev / Vercel shape gives levels from reasoning_options", () => {
    const body = fixture("vercel-models.json");
    expect(parseModelList(body, "anthropic/claude-fable-5")).toMatchObject({
      reasoning: "yes",
      levels: ["low", "medium", "high", "xhigh", "max"],
      canDisable: false,
      contextWindow: 1_000_000,
      maxOutput: 128_000,
    });
    expect(parseModelList(body, "alibaba/qwen-3-32b")).toMatchObject({ levels: ["low", "medium", "high"], canDisable: true });
  });
});

describe("local servers (shapes from their API docs)", () => {
  it("Ollama /api/show gives thinking values, the default, and the context length", () => {
    expect(parseOllamaShow(fixture("ollama-show.json"))).toEqual({
      reasoning: "yes",
      levels: ["low", "medium", "high"],
      canDisable: false,
      defaultLevel: "medium",
      contextWindow: 40_960,
      image: false,
    });
  });

  it("LM Studio: on/off says it reasons and can turn off, with no levels; levels when listed", () => {
    const body = fixture("lmstudio-models.json");
    expect(parseLMStudioModels(body, "deepseek-r1")).toMatchObject({ reasoning: "yes", contextWindow: 131_072, image: false });
    expect(parseLMStudioModels(body, "deepseek-r1")?.levels).toBeUndefined();
    // On/off lists no levels, but it still says the model can be turned off.
    expect(parseLMStudioModels(body, "deepseek-r1")).toMatchObject({ canDisable: true, values: { off: "off" } });
    expect(parseLMStudioModels(body, "openai/gpt-oss-20b")).toMatchObject({ levels: ["low", "medium", "high"], defaultLevel: "medium" });
  });

  it("LM Studio: a row without a reasoning config is unknown, not 'cannot reason' (#576 L7)", () => {
    const body = {
      models: [
        { key: "plain", max_context_length: 8192, capabilities: { vision: false } },
        { key: "reasoning-flag-only", max_context_length: 8192, capabilities: { reasoning: {} } },
      ],
    };
    // LM Studio leaves `reasoning` absent when no config is exposed; absence is unknown, never "no".
    expect(parseLMStudioModels(body, "plain")).toMatchObject({ reasoning: "unknown", contextWindow: 8192, image: false });
    // A reasoning object without allowed_options still says the model reasons (unchanged).
    expect(parseLMStudioModels(body, "reasoning-flag-only")?.reasoning).toBe("yes");
    // Unknown must not block a later source that knows (merge is first-answer-wins).
    const merged = mergeCapabilities([
      { source: "LM Studio /api/v1/models", answer: parseLMStudioModels(body, "plain") },
      { source: "llama.cpp /props", answer: { reasoning: "yes", levels: ["low"] } },
    ]);
    expect(merged.reasoning).toBe("yes");
  });

  it("llama.cpp /props gives the template's levels and the context size", () => {
    expect(parseLlamaCppProps(fixture("llamacpp-props.json"))).toEqual({
      reasoning: "yes",
      levels: ["low", "medium", "high"],
      canDisable: true,
      contextWindow: 8192,
      image: false,
    });
  });

  it("llama.cpp: a rejected effort level is not offered (#576 L8)", () => {
    // llama.cpp answers HTTP 400 for a rejected effort, so it must never reach the effort control.
    const props = {
      chat_template_caps: { reasoning_effort_levels: ["low", "medium", "high", "max"], reasoning_effort_rejected: ["MAX", "High"] },
      default_generation_settings: { n_ctx: 8192 },
    };
    const answer = parseLlamaCppProps(props);
    expect(answer?.levels).toEqual(["low", "medium"]);
    expect(answer).toMatchObject({ reasoning: "yes", contextWindow: 8192 });

    const noRejectedList = {
      chat_template_caps: { reasoning_effort_levels: ["low", "high"] },
      default_generation_settings: { n_ctx: 8192 },
    };
    expect(parseLlamaCppProps(noRejectedList)?.levels).toEqual(["low", "high"]);

    const allRejected = {
      chat_template_caps: { reasoning_effort_levels: ["max"], reasoning_effort_rejected: ["max"] },
      default_generation_settings: { n_ctx: 8192 },
    };
    // No level can be offered, but the model still reasons and turns off with "none".
    expect(parseLlamaCppProps(allRejected)).toMatchObject({ reasoning: "yes", canDisable: true, contextWindow: 8192 });
    expect(parseLlamaCppProps(allRejected)?.levels).toBeUndefined();
  });

  it("ignores a body that is not the server's shape", () => {
    expect(parseLlamaCppProps({ data: [] })).toBeUndefined();
    expect(parseOllamaShow("nope")).toBeUndefined();
  });
});

describe("mergeCapabilities", () => {
  it("takes each field from the first source that answers it, and records the source", () => {
    const merged = mergeCapabilities([
      { source: "settings", answer: { contextWindow: 32_000 } },
      { source: "LiteLLM /model_group/info", answer: { reasoning: "yes", levels: ["low", "high"], contextWindow: 200_000 } },
      { source: "OpenRouter catalog", answer: { reasoning: "no", maxOutput: 8000 } },
    ]);
    expect(merged).toMatchObject({ reasoning: "yes", levels: ["low", "high"], contextWindow: 32_000, maxOutput: 8000 });
    expect(merged.sources).toEqual({
      contextWindow: "settings",
      reasoning: "LiteLLM /model_group/info",
      levels: "LiteLLM /model_group/info",
      maxOutput: "OpenRouter catalog",
    });
  });

  it("keeps unknown and no apart: nothing answered stays unknown", () => {
    expect(mergeCapabilities([{ source: "gateway /models", answer: {} }]).reasoning).toBe("unknown");
  });
});

describe("readEffortList", () => {
  it("orders levels on our ladder and reads none, off, and false as can-disable", () => {
    expect(readEffortList(["max", "high", "low", "none"])).toMatchObject({ levels: ["low", "high", "max"], canDisable: true });
    expect(readEffortList([false, "high"])).toMatchObject({ levels: ["high"], canDisable: true });
  });

  it("keeps the word a source lists for each level and for off, so requests send it as listed", () => {
    expect(readEffortList(["Off", "low", "High"]).values).toEqual({ off: "Off", high: "High" });
  });

  it("drops words it does not know", () => {
    expect(readEffortList(["ultra", "medium"]).levels).toEqual(["medium"]);
  });
});

describe("capability probe auth", () => {
  afterEach(() => resetCapabilityStoreForTests());

  function probeWith(apiKey: string): Promise<Array<Record<string, string>>> {
    const sent: Array<Record<string, string>> = [];
    configureCapabilityProbe({
      fetcher: () => async (request) => {
        sent.push(request.headers ?? {});
        return { status: 200, text: "{}", headers: {} };
      },
      apiKey: () => apiKey,
    });
    return refreshCapabilities("openai-compatible", "http://127.0.0.1:1234/v1", "model").then(() => sent);
  }

  it("does not send Authorization for the no-key placeholder", async () => {
    const sent = await probeWith(NO_API_KEY_PLACEHOLDER);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some((headers) => "Authorization" in headers)).toBe(false);
  });

  it("still sends Authorization for a real key", async () => {
    const sent = await probeWith("sk-test");
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((headers) => headers.Authorization === "Bearer sk-test")).toBe(true);
  });
});

describe("gateway model list cache (F5)", () => {
  const BASE = "https://gateway.example/v1";
  const ok = (body: unknown) => ({ status: 200, text: JSON.stringify(body), headers: {} });
  const missing = { status: 404, text: "", headers: {} };

  afterEach(() => resetCapabilityStoreForTests());

  it("persists the list with its env and time, survives a reload", async () => {
    const adapter = new MemoryAdapter();
    const path = "cache.json";
    let network = 0;
    const fetcher = async (request: { url: string }) => {
      network += 1;
      if (new URL(request.url).pathname === "/v1/models") {
        return ok({ data: [{ id: "model-a", context_length: 128_000 }, { id: "model-b" }] });
      }
      return missing;
    };
    configureCapabilityProbe({
      fetcher: () => fetcher as never,
      apiKey: () => "key",
      adapter: adapter.asDataAdapter(),
      path,
    });
    await refreshCapabilities("openai-compatible", BASE, "model-a");
    expect(gatewayModelListed("openai-compatible", BASE, "model-a")).toBe(true);
    const saved = JSON.parse(adapter.files.get(path) ?? "{}") as {
      entries: Record<string, { fetchedAt: number; env: number }>;
      modelLists?: Record<string, { fetchedAt: number; env: number; ids: string[] }>;
    };
    const [entry] = Object.values(saved.entries);
    const [list] = Object.values(saved.modelLists ?? {});
    expect(list?.ids).toEqual(["model-a", "model-b"]);
    expect(list?.fetchedAt).toBe(entry?.fetchedAt);
    expect(list?.env).toBe(entry?.env);
    expect(list?.env).toBe(fnv1a32("key\u0000"));

    resetCapabilityStoreForTests();
    const callsBefore = network;
    configureCapabilityProbe({
      fetcher: () => (async () => {
        throw new Error("network must not be used while the fresh entry is cached");
      }) as never,
      apiKey: () => "key",
      adapter: adapter.asDataAdapter(),
      path,
    });
    await refreshCapabilities("openai-compatible", BASE, "model-a");
    expect(network).toBe(callsBefore);
    expect(gatewayModelListed("openai-compatible", BASE, "model-a")).toBe(true);
    expect(gatewayModelListed("openai-compatible", BASE, "model-b")).toBe(true);
  });

  it("loads an old cache file without model lists", async () => {
    const adapter = new MemoryAdapter();
    const path = "cache.json";
    const key = "openai-compatible|https://gateway.example/v1|old-model";
    adapter.seed(
      path,
      JSON.stringify({
        version: 4,
        entries: {
          [key]: {
            fetchedAt: Date.now(),
            found: true,
            capabilities: { reasoning: "no", sources: {} },
            env: fnv1a32("key\u0000"),
          },
        },
      }),
    );
    configureCapabilityProbe({
      fetcher: () => (async () => {
        throw new Error("network must not be used");
      }) as never,
      apiKey: () => "key",
      adapter: adapter.asDataAdapter(),
      path,
    });
    await refreshCapabilities("openai-compatible", BASE, "old-model");
    expect(gatewayCapabilities("openai-compatible", BASE, "old-model")).toMatchObject({ reasoning: "no" });
    expect(gatewayModelListed("openai-compatible", BASE, "old-model")).toBeUndefined();
  });

  it("ignores a list whose probe environment changed before the probe landed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const adapter = new MemoryAdapter();
    const fetcher = async (request: { url: string }) => {
      if (new URL(request.url).pathname === "/v1/models") {
        started();
        await gate;
        return ok({ data: [{ id: "old-model" }] });
      }
      return missing;
    };
    configureCapabilityProbe({
      fetcher: () => fetcher as never,
      apiKey: () => "key-1",
      adapter: adapter.asDataAdapter(),
      path: "cache.json",
    });
    const probe = refreshCapabilities("openai-compatible", BASE, "old-model");
    await began;
    configureCapabilityProbe({
      fetcher: () => fetcher as never,
      apiKey: () => "key-2",
      adapter: adapter.asDataAdapter(),
      path: "cache.json",
    });
    release();
    await probe;
    expect(gatewayModelListed("openai-compatible", BASE, "old-model")).toBeUndefined();
    expect(adapter.files.has("cache.json")).toBe(false);
  });

  it("a new probe replaces the old list and combines the two endpoints of that probe", async () => {
    let phase = 1;
    const fetcher = async (request: { url: string }) => {
      const pathname = new URL(request.url).pathname;
      if (phase === 1 && pathname === "/v1/models") return ok({ data: [{ id: "old-a" }, { id: "old-b" }] });
      if (phase === 2 && pathname === "/v1/models") return ok({ data: [{ id: "new-b" }] });
      if (phase === 2 && pathname === "/api/v1/models") return ok({ models: [{ key: "new-c" }] });
      return missing;
    };
    configureCapabilityProbe({ fetcher: () => fetcher as never, apiKey: () => "key" });
    await refreshCapabilities("openai-compatible", BASE, "model-one");
    phase = 2;
    await refreshCapabilities("openai-compatible", BASE, "model-two");
    expect(gatewayModelListed("openai-compatible", BASE, "new-b")).toBe(true);
    expect(gatewayModelListed("openai-compatible", BASE, "new-c")).toBe(true);
    expect(gatewayModelListed("openai-compatible", BASE, "old-a")).toBe(false);
  });

  it("two profiles on one gateway each ask with their own key and keep their own answer", async () => {
    const keys: Array<string | undefined> = [];
    const fetcher = async (request: { url: string; headers?: Record<string, string> }) => {
      if (new URL(request.url).pathname !== "/v1/models") return missing;
      keys.push(request.headers?.Authorization);
      if (request.headers?.Authorization !== "Bearer work-key") return { status: 401, text: "", headers: {} };
      return ok({ data: [{ id: "m", context_length: 64_000 }] });
    };
    const apiKey = (_provider: string, _url: string, profileId?: string) => (profileId === "p-work" ? "work-key" : "old-key");
    configureCapabilityProbe({ fetcher: () => fetcher as never, apiKey });
    expect((await refreshCapabilities("openai-compatible", BASE, "m"))?.contextWindow).toBeUndefined();
    expect((await refreshCapabilities("openai-compatible", BASE, "m", "p-work"))?.contextWindow).toBe(64_000);
    expect(gatewayModelListed("openai-compatible", BASE, "other", "p-work")).toBe(false);
    expect(gatewayModelListed("openai-compatible", BASE, "other")).toBeUndefined();
    // Reading one and then the other asks nothing again: neither answer replaced the other.
    expect(gatewayCapabilities("openai-compatible", BASE, "m")?.contextWindow).toBeUndefined();
    expect(gatewayCapabilities("openai-compatible", BASE, "m", "p-work")?.contextWindow).toBe(64_000);
    await Promise.resolve();
    expect(keys).toEqual(["Bearer old-key", "Bearer work-key"]);
  });
});
