import { afterEach, describe, expect, it } from "vitest";
import { Notice } from "obsidian";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { AgentService } from "../../../src/agent/agent-service";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { parseSessionEntries, type SessionEntry } from "../../../src/session/jsonl";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { clearPricingCacheForTests, seedPricingCacheForTests } from "../../../src/llm/pricing-cache";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import {
  controlledStreamFn,
  makeGatewayService,
  minimalApp,
  seedOpenRouterWindow,
  waitFor,
} from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";

function settingsFor(overrides: Partial<AgenticChatSettings> = {}): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    openrouterModel: "default/model",
    thinkingLevel: "low",
    ...overrides,
  };
}

function serviceOn(
  settings: AgenticChatSettings,
  streamFn: StreamFn,
  adapter = new MemoryAdapter(),
): AgentService {
  const sessionManager = new ObsidianSessionManager(
    adapter.asDataAdapter(),
    "sessions",
    "vault:test",
    new SessionWriteRegistry(),
  );
  return new AgentService({
    app: minimalApp(),
    getSettings: () => settings,
    getMode: () => "safe",
    sessionManager,
    confirmToolCall: async () => ({ approved: true, remember: false }),
    streamFn,
  });
}

function serviceLoading(
  settings: AgenticChatSettings,
  adapter: MemoryAdapter,
  streamFn: StreamFn,
): AgentService {
  return serviceOn(settings, streamFn, adapter);
}

function storedModelChanges(adapter: MemoryAdapter, path: string): Array<{ provider: string; modelId: string }> {
  return parseSessionEntries(adapter.files.get(path) ?? "")
    .filter((entry): entry is Extract<SessionEntry, { type: "model_change" }> => entry.type === "model_change")
    .map((entry) => ({ provider: entry.provider, modelId: entry.modelId }));
}

function fallbackSessionFile(id: string): string {
  const header = { type: "session", version: 1, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "vault:test" };
  const modelChange = {
    type: "model_change",
    id: "c1",
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    provider: "openai-compatible",
    modelId: "stored/model",
  };
  const thinking = {
    type: "thinking_level_change",
    id: "c2",
    parentId: "c1",
    timestamp: "2026-01-01T00:00:02.000Z",
    thinkingLevel: "low",
  };
  return [header, modelChange, thinking].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

function lostGatewaySettings(): AgenticChatSettings {
  return settingsFor({
    provider: "openrouter",
    openrouterModel: "fallback/model",
    openaiCompatibleBaseUrl: "https://gateway.example.com/v1",
    openaiCompatibleApiKey: "",
  });
}

afterEach(() => {
  clearPricingCacheForTests();
  (Notice as unknown as { instances: unknown[] }).instances.length = 0;
});

describe("per-chat model selection", () => {
  it("changes the model of one chat only, and a running turn keeps the model it started with", async () => {
    seedOpenRouterWindow("default/model", "model/a", "model/b");
    const settings = settingsFor();
    const a = controlledStreamFn(["a first", "a second"]);
    const b = controlledStreamFn(["b reply"]);
    const tabA = serviceOn(settings, a.streamFn);
    const tabB = serviceOn(settings, b.streamFn);
    await tabA.initialize();
    await tabB.initialize();
    await tabB.newSession();

    // Start a turn in A on the default model; change A while that turn runs.
    const running = tabA.sendPrompt("first in A");
    await waitFor(() => a.runs.length === 1, "A's first request");
    const oldModel = tabA.getActiveModelId();
    await tabA.setActiveModel("openrouter", "model/a");
    expect(tabA.getActiveModelId()).toBe("model/a");
    expect(settings.openrouterModel).toBe("default/model");
    // B still has its own session, even if it is running too.
    const runningB = tabB.sendPrompt("only in B");
    await waitFor(() => b.runs.length === 1, "B's request");
    expect(tabB.getActiveModelId()).toBe(oldModel);

    a.runs[0].finish();
    await running;
    b.runs[0].finish();
    await runningB;
    expect((tabA.getMessages().at(-1) as { model?: string } | undefined)?.model).toBe(oldModel);

    // The next turn in A uses the newly chosen model.
    const next = tabA.sendPrompt("second in A");
    await waitFor(() => a.runs.length === 2, "A's second request");
    a.runs[1].finish();
    await next;
    expect((tabA.getMessages().at(-1) as { model?: string } | undefined)?.model).toBe("model/a");
    expect(tabB.getActiveModelId()).toBe(oldModel);
    await Promise.all([tabA.dispose(), tabB.dispose()]);
  });

  it("keeps each chat's model and effort across a reload, and an old session without one follows the default", async () => {
    seedOpenRouterWindow("default/model", "a/model", "b/model", "new/default", "moved/default");
    const adapter = new MemoryAdapter();
    const firstSettings = settingsFor();
    const a = serviceOn(firstSettings, controlledStreamFn([]).streamFn, adapter);
    const b = serviceOn(firstSettings, controlledStreamFn([]).streamFn, adapter);
    await a.initialize();
    await b.newSession();
    const pathA = a.getSessionInfo()?.path as string;
    const pathB = b.getSessionInfo()?.path as string;
    await a.setActiveModel("openrouter", "a/model");
    await a.setActiveThinkingLevel("high");
    await b.setActiveModel("openrouter", "b/model");
    await b.setActiveThinkingLevel("off");
    await a.dispose();
    await b.dispose();

    const reloadedSettings = settingsFor({ openrouterModel: "new/default", thinkingLevel: "medium" });
    const reloadedA = serviceLoading(reloadedSettings, adapter, controlledStreamFn([]).streamFn);
    const reloadedB = serviceLoading(reloadedSettings, adapter, controlledStreamFn([]).streamFn);
    await reloadedA.loadSession(pathA);
    await reloadedB.loadSession(pathB);
    expect(reloadedA.getActiveModelId()).toBe("a/model");
    expect(reloadedA.getActiveThinkingLevel()).toBe("high");
    expect(reloadedB.getActiveModelId()).toBe("b/model");
    expect(reloadedB.getActiveThinkingLevel()).toBe("off");

    // Changing the settings default never overwrites a stored chat model.
    reloadedSettings.openrouterModel = "moved/default";
    reloadedSettings.thinkingLevel = "low";
    expect(reloadedA.getActiveModelId()).toBe("a/model");
    expect(reloadedA.getActiveThinkingLevel()).toBe("high");
    expect(reloadedB.getActiveModelId()).toBe("b/model");

    // A session saved before model_change/thinking_level_change existed has no stored model.
    const header = { type: "session", version: 1, id: "old", timestamp: "2026-01-01T00:00:00.000Z", cwd: "vault:test" };
    const message = {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "old question" }], timestamp: 1 },
    };
    adapter.files.set("sessions/old.jsonl", `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
    const old = serviceLoading(reloadedSettings, adapter, controlledStreamFn([]).streamFn);
    await old.loadSession("sessions/old.jsonl");
    expect(old.getActiveModelId()).toBe("moved/default");
    expect(old.getActiveThinkingLevel()).toBe("low");
    reloadedSettings.openrouterModel = "new/default";
    expect(old.getActiveModelId()).toBe("new/default");
    await Promise.all([reloadedA.dispose(), reloadedB.dispose(), old.dispose()]);
  });

  it("audit and subagents keep the running turn's model after a pick mid-turn (#782 review)", async () => {
    seedOpenRouterWindow("default/model", "model/a");
    const adapter = new MemoryAdapter();
    const a = controlledStreamFn(["reply"]);
    const service = serviceOn(settingsFor(), a.streamFn, adapter);
    await service.initialize();
    const path = service.getSessionInfo()?.path as string;
    const running = service.sendPrompt("hello");
    await waitFor(() => a.runs.length === 1, "the turn's request");
    await service.setActiveModel("openrouter", "model/a");
    // The chip shows the next turn's model; the running turn's records keep the old one.
    expect(service.getActiveModelId()).toBe("model/a");
    a.runs[0].finish();
    await running;
    const audits = parseSessionEntries(adapter.files.get(path) ?? "")
      .filter((entry): entry is Extract<SessionEntry, { type: "action_audit" }> => entry.type === "action_audit")
      .map((entry) => entry.event as { category: string; action: string; modelId?: string })
      .filter((event) => event.category === "turn")
      .map((event) => `${event.action}:${event.modelId}`);
    expect(audits).toEqual(["agent_start:default/model", "agent_end:default/model"]);
    await service.dispose();
  });

  it("refuses a /model pick when the chat changed while the model list loaded (#782 review)", async () => {
    seedOpenRouterWindow("default/model", "model/a");
    const adapter = new MemoryAdapter();
    const service = serviceOn(settingsFor(), controlledStreamFn([]).streamFn, adapter);
    await service.initialize();
    const pathA = service.getSessionInfo()?.path as string;
    const binding = service.chatBinding();
    await service.newSession();
    const pathB = service.getSessionInfo()?.path as string;
    await expect(service.setActiveModel("openrouter", "model/a", binding)).rejects.toThrow(
      "The chat changed before the model was saved. Pick the model again.",
    );
    expect(storedModelChanges(adapter, pathA)).toEqual([{ provider: "openrouter", modelId: "default/model" }]);
    expect(storedModelChanges(adapter, pathB)).toEqual([{ provider: "openrouter", modelId: "default/model" }]);
    await service.dispose();
  });

  it("does not apply a model picked while another chat loads", async () => {
    seedOpenRouterWindow("default/model", "model/a", "model/b");
    const adapter = new MemoryAdapter();
    const settings = settingsFor();
    const service = serviceOn(settings, controlledStreamFn([]).streamFn, adapter);
    await service.initialize();
    const pathA = service.getSessionInfo()?.path as string;
    await service.setActiveModel("openrouter", "model/a");
    await service.newSession();
    const pathB = service.getSessionInfo()?.path as string;
    await service.loadSession(pathA);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    adapter.delayNextRead(pathB, gate);
    const swap = service.loadSession(pathB);
    await waitFor(() => service.getSessionSwapState() === "loading", "swap to B loading");
    const pick = service.setActiveModel("openrouter", "model/b");
    const pickResult = expect(pick).rejects.toThrow(
      "The chat changed before the model was saved. Pick the model again.",
    );
    release();
    await swap;
    await pickResult;

    expect(storedModelChanges(adapter, pathA)).toEqual([
      { provider: "openrouter", modelId: "default/model" },
      { provider: "openrouter", modelId: "model/a" },
    ]);
    expect(storedModelChanges(adapter, pathB)).toEqual([
      { provider: "openrouter", modelId: "default/model" },
    ]);
    expect(service.getActiveModelId()).toBe("default/model");
    await service.dispose();
  });

  it("a chat whose profile has no key sends nothing, keeps its profile, and says what to do (#673)", async () => {
    seedOpenRouterWindow("fallback/model");
    const adapter = new MemoryAdapter();
    adapter.seed("sessions/lost.jsonl", fallbackSessionFile("s1"));
    const stream = controlledStreamFn(["must not run"]);
    const service = serviceLoading(lostGatewaySettings(), adapter, stream.streamFn);
    await service.loadSession("sessions/lost.jsonl");

    // The chat does not move to the default provider by itself.
    expect(service.getActiveProvider()).toBe("openai-compatible");
    expect(service.getActiveModelId()).toBe("stored/model");
    await service.sendPrompt("secret local text");
    expect(stream.runs).toHaveLength(0);
    expect(service.getMessages()).toHaveLength(0);
    expect(service.promptBlockReason()).toMatch(/OpenAI-compatible.*no API key.*\/model/);

    // Picking a profile unblocks it, for this chat only.
    await service.setActiveModel("openrouter", "fallback/model");
    expect(service.promptBlockReason()).toBeUndefined();
    expect(storedModelChanges(adapter, "sessions/lost.jsonl").map((entry) => entry.modelId)).toEqual(["stored/model", "fallback/model"]);
    await service.dispose();
  });

  it("notices a lost profile once per chat, not once per tab", async () => {
    seedOpenRouterWindow("fallback/model");
    const adapter = new MemoryAdapter();
    adapter.seed("sessions/fallback-one.jsonl", fallbackSessionFile("s1"));
    adapter.seed("sessions/fallback-two.jsonl", fallbackSessionFile("s2"));
    const service = serviceLoading(lostGatewaySettings(), adapter, controlledStreamFn([]).streamFn);
    const lostNotices = () =>
      (Notice as unknown as { instances: Array<{ message: string }> }).instances
        .map((notice) => notice.message)
        .filter((message) => message.includes("has no API key"));

    await service.loadSession("sessions/fallback-one.jsonl");
    await service.loadSession("sessions/fallback-two.jsonl");
    expect(lostNotices()).toHaveLength(2);

    // Redrawing the same chat does not repeat its notice.
    await service.loadSession("sessions/fallback-two.jsonl");
    expect(lostNotices()).toHaveLength(2);
    await service.dispose();
  });

  it("prices each turn with the model that turn used", async () => {
    seedOpenRouterWindow("model/a", "model/b");
    // Give each model its own catalog price (per million tokens, as pi-ai's model.cost holds).
    seedPricingCacheForTests({
      "model/a": { id: "model/a", n: "Model A", c: 128_000, m: 4_096, pi: 10, po: 20, pr: 0, pw: 0, t: 1, re: 1, tlm: null, im: 1 },
      "model/b": { id: "model/b", n: "Model B", c: 128_000, m: 4_096, pi: 100, po: 200, pr: 0, pw: 0, t: 1, re: 1, tlm: null, im: 1 },
    });
    const usage = { prompt_tokens: 1000, completion_tokens: 500 };
    const { service, gateway } = await makeGatewayService({
      provider: "openai-compatible",
      turns: [text("first", { usage }), text("second", { usage })],
      settings: { openaiCompatibleModel: "model/a" },
    });
    await service.sendPrompt("turn one");
    const first = service.getMessages().filter((message) => message.role === "assistant").at(-1) as {
      model?: string;
      usage?: { cost?: { total?: number } };
    };
    expect(first.model).toBe("model/a");
    expect(first.usage?.cost?.total).toBeCloseTo(1000 * 0.00001 + 500 * 0.00002, 10);

    await service.setActiveModel("openai-compatible", "model/b");
    await service.sendPrompt("turn two");
    const assistant = service.getMessages().filter((message) => message.role === "assistant");
    const second = assistant.at(-1) as { model?: string; usage?: { cost?: { total?: number } } };
    expect(second.model).toBe("model/b");
    expect(second.usage?.cost?.total).toBeCloseTo(1000 * 0.0001 + 500 * 0.0002, 10);
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(
      1000 * 0.00001 + 500 * 0.00002 + 1000 * 0.0001 + 500 * 0.0002,
      10,
    );
    expect(gateway.chatRequests.map((request) => request.body?.model)).toEqual(["model/a", "model/b"]);
  });

  it("summarizes compaction with the chat's own model", async () => {
    seedOpenRouterWindow("model/a", "model/b");
    const { service, gateway } = await makeGatewayService({
      provider: "openrouter",
      turns: [text("first answer"), text("second answer"), text("short summary")],
      settings: { openrouterModel: "model/a" },
    });
    await service.sendPrompt("first request ".repeat(100));
    await service.sendPrompt("second request ".repeat(100));
    await service.setActiveModel("openrouter", "model/b");
    const result = await service.compactNow();
    expect(result.compacted).toBe(true);
    // The summary request uses the chat's new model, not the settings default.
    expect(gateway.chatRequests.at(-1)?.body?.model).toBe("model/b");
  });

  it("refreshes a changed profile base URL and contextWindow before running manual /compact", async () => {
    seedOpenRouterWindow("model/a");
    const { service, gateway, settings } = await makeGatewayService({
      provider: "openai-compatible",
      turns: [text("first answer"), text("second answer"), text("summary from gateway 2")],
      settings: {
        openaiCompatibleBaseUrl: "https://gateway-1.example/v1",
        openaiCompatibleModel: "model/a",
        openaiCompatibleContextWindow: 128_000,
      },
    });
    await service.sendPrompt("first ".repeat(80));
    await service.sendPrompt("second ".repeat(80));
    settings.openaiCompatibleBaseUrl = "https://gateway-2.example/v1";
    settings.openaiCompatibleContextWindow = 64_000;
    const result = await service.compactNow();
    expect(result.compacted).toBe(true);
    if (result.compacted) expect(result.contextWindow).toBe(64_000);
    expect(gateway.chatRequests).toHaveLength(3);
    expect(gateway.chatRequests[0]?.url).toContain("https://gateway-1.example/v1");
    expect(gateway.chatRequests[2]?.url).toContain("https://gateway-2.example/v1");
  });

  it("pins the first usable model on a chat created with an empty profile model", async () => {
    seedOpenRouterWindow("first/model", "later/model");
    const adapter = new MemoryAdapter();
    const settings = settingsFor({ openrouterModel: "" });
    const stream = controlledStreamFn(["hello"]);
    const service = serviceOn(settings, stream.streamFn, adapter);
    await service.initialize();
    const path = service.getSessionInfo()?.path as string;

    settings.openrouterModel = "first/model";
    const turn = service.sendPrompt("hi");
    await waitFor(() => stream.runs.length === 1, "first turn");
    stream.runs[0].finish();
    await turn;

    settings.openrouterModel = "later/model";
    expect(service.getActiveModelId()).toBe("first/model");
    expect(storedModelChanges(adapter, path).at(-1)?.modelId).toBe("first/model");
    await service.dispose();
  });

  it("preserves a legacy conversation's effective effort when switching profiles", async () => {
    seedOpenRouterWindow("model/a");
    const adapter = new MemoryAdapter();
    const header = { type: "session", version: 1, id: "legacy", timestamp: "2026-01-01T00:00:00.000Z", cwd: "vault:test" };
    const message = {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "legacy" }], timestamp: 1 },
    };
    adapter.seed("sessions/legacy.jsonl", `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
    const settings = settingsFor({
      openrouterModel: "model/a",
      thinkingLevel: "high",
      profiles: {
        "p-custom": {
          name: "Custom",
          provider: "openrouter",
          baseUrl: "",
          baseUrlCredentials: "",
          apiFormat: "chat-completions",
          apiKey: "sk-custom",
          model: "model/a",
          contextWindow: 0,
          thinkingLevel: "off",
        },
      },
    });
    const service = serviceLoading(settings, adapter, controlledStreamFn([]).streamFn);
    await service.loadSession("sessions/legacy.jsonl");
    expect(service.getActiveThinkingLevel()).toBe("high");

    await service.setActiveModel("p-custom", "model/a");
    expect(service.getActiveThinkingLevel()).toBe("high");
    await service.dispose();
  });

  it("F6: a model and effort picked during automatic compaction wait for the next turn", async () => {
    const BIG_USAGE = { prompt_tokens: 110_000, completion_tokens: 100 };
    const pick = { run: async (): Promise<void> => {} };
    const { service, gateway } = await makeGatewayService({
      provider: "openai-compatible",
      turns: Array.from({ length: 6 }, () => text("ok", { usage: BIG_USAGE })),
      settings: {
        openaiCompatibleModel: "model/a",
        openaiCompatibleContextWindow: 128_000,
        thinkingLevel: "low",
      },
      summarize: async () => {
        await pick.run();
        return "Summary of earlier turns.";
      },
    });
    pick.run = async () => {
      await service.setActiveModel("openai-compatible", "model/b");
      await service.setActiveThinkingLevel("high");
    };
    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    await service.sendPrompt("third");
    const third = gateway.chatRequests[2]?.body;
    expect(third?.model).toBe("model/a");
    expect(third?.reasoning_effort).toBe("low");
    expect(service.getActiveModelId()).toBe("model/b");
    expect(service.getActiveThinkingLevel()).toBe("high");
  });
});
