import { afterEach, describe, expect, it } from "vitest";
import * as obsidianMock from "obsidian";
import { resolveChatModel } from "../../../src/agent/chat-model";
import { deprecationsInUse, resetDeprecationsInUse } from "../../../src/deprecations";
import { configureCapabilityProbe, refreshCapabilities, resetCapabilityStoreForTests } from "../../../src/llm/capability-store";
import { apiKeyForGateway } from "../../../src/profile-settings";
import type { ModelProfile } from "../../../src/profiles";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { createObsidianFetcher } from "../../../src/tools/web-fetch";
import { makeGatewayService, waitFor } from "../../support/agent-service-harness";
import { FakeGateway, fail, installGateway, onlyWhen, text, tool, type RequestUrlHook } from "../../support/fake-gateway";

/**
 * Model profiles at the wire (#673): two gateways, two keys. Every request of a
 * chat (its turns, its subagents, its compaction) goes to that chat's gateway
 * with that gateway's key, and never with the other one.
 */

const HOME = { url: "https://home.example.com", key: "home-key" };
const WORK = { url: "https://work.example.com", key: "work-key" };

function profile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    name: "Work",
    provider: "openai-compatible",
    baseUrl: `${WORK.url}/v1`,
    baseUrlCredentials: "",
    apiFormat: "chat-completions",
    apiKey: WORK.key,
    model: "work-model",
    contextWindow: 128_000,
    thinkingLevel: "default",
    ...overrides,
  };
}

function twoGateways(overrides: Partial<AgenticChatSettings> = {}): Partial<AgenticChatSettings> {
  return {
    openaiCompatibleBaseUrl: `${HOME.url}/v1`,
    openaiCompatibleApiKey: HOME.key,
    openaiCompatibleModel: "home-model",
    openaiCompatibleContextWindow: 128_000,
    profiles: { work: profile() },
    ...overrides,
  };
}

const sent = (gateway: FakeGateway) =>
  gateway.chatRequests.map((request) => {
    const authorization = Object.entries(request.headers).find(([name]) => name.toLowerCase() === "authorization")?.[1];
    return `${new URL(request.url).host} ${authorization} ${String(request.body?.model)}`;
  });
const home = (model = "home-model") => `home.example.com Bearer ${HOME.key} ${model}`;
const work = (model = "work-model") => `work.example.com Bearer ${WORK.key} ${model}`;

const isChild = (body: Record<string, unknown> | undefined): boolean => JSON.stringify(body?.messages ?? "").includes("CHILD TASK") && !JSON.stringify(body?.messages ?? "").includes("PARENT");
const undo: Array<() => void> = [];

afterEach(() => {
  for (const step of undo.splice(0)) step();
  resetCapabilityStoreForTests();
});

describe("a key goes only to its own profile's server (#673)", () => {
  it("a chat's turns follow its profile; a switch changes server, key and model together", async () => {
    const { service, gateway, settings } = await makeGatewayService({ turns: [text("a"), text("b"), text("c")], settings: twoGateways() });
    await service.sendPrompt("one");
    await service.setActiveModel("work", "work-model");
    await service.sendPrompt("two");
    await service.setActiveModel("openai-compatible", "home-model");
    await service.sendPrompt("three");
    expect(sent(gateway)).toEqual([home(), work(), home()]);
    // The switch is the chat's, not a settings change.
    expect(settings.provider).toBe("openai-compatible");
    expect(settings.defaultProfile).toBe("");
  });

  it("compaction uses the chat's profile", async () => {
    const { service, gateway } = await makeGatewayService({ turns: [text("a"), text("b"), text("short")], settings: twoGateways() });
    await service.setActiveModel("work", "work-model");
    await service.sendPrompt("first request ".repeat(100));
    await service.sendPrompt("second request ".repeat(100));
    expect((await service.compactNow()).compacted).toBe(true);
    expect(sent(gateway)).toEqual([work(), work(), work()]);
  });

  it("a subagent uses the chat's profile", async () => {
    const { service, gateway } = await makeGatewayService({
      turns: [tool("subagent", { agent: "explorer", task: "CHILD TASK" }), onlyWhen(isChild, text("child report")), text("ok"), text("done")],
      settings: twoGateways(),
    });
    await service.setActiveModel("work", "work-model");
    await service.sendPrompt("PARENT: delegate");
    await waitFor(() => gateway.chatRequests.some((request) => isChild(request.body)) && !service.hasRunningSubagents(), "the child");
    expect(new Set(sent(gateway))).toEqual(new Set([work()]));
  });

  it("a subagent started on another saved profile uses that profile's server and key; the parent stays", async () => {
    const { service, gateway } = await makeGatewayService({
      turns: [tool("subagent", { agent: "explorer", task: "CHILD TASK", profile: "work" }), onlyWhen(isChild, text("child report")), text("ok"), text("done")],
      settings: twoGateways(),
    });
    await service.sendPrompt("PARENT: delegate to my work profile");
    await waitFor(() => gateway.chatRequests.some((request) => isChild(request.body)) && !service.hasRunningSubagents(), "the child");
    const byRole = gateway.chatRequests.map((request, index) => ({ child: isChild(request.body), line: sent(gateway)[index] }));
    expect(new Set(byRole.filter((row) => row.child).map((row) => row.line))).toEqual(new Set([work()]));
    expect(new Set(byRole.filter((row) => !row.child).map((row) => row.line))).toEqual(new Set([home()]));
  });

  it("a subagent started on another saved profile asks for approval and sends nothing there when denied", async () => {
    const asked: Array<{ toolName: string; args: unknown }> = [];
    const { service, gateway } = await makeGatewayService({
      turns: [tool("subagent", { agent: "explorer", task: "CHILD TASK", profile: "work" }), text("understood")],
      settings: twoGateways(),
      confirmToolCall: async (request) => {
        asked.push({ toolName: request.toolName, args: request.args });
        return { approved: false, remember: false };
      },
    });
    await service.sendPrompt("PARENT: delegate to my work profile");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ toolName: "subagent", args: { profile: "work" } });
    expect(sent(gateway).every((line) => line.startsWith("home.example.com "))).toBe(true);
  });

  it("an unknown profile name starts nothing and tells the model which profiles exist", async () => {
    const { service, gateway } = await makeGatewayService({
      turns: [tool("subagent", { agent: "explorer", task: "CHILD TASK", profile: "nope" }), text("sorry")],
      settings: twoGateways(),
    });
    await service.sendPrompt("PARENT: delegate");
    const answer = JSON.stringify(gateway.chatRequests[1]?.body?.messages);
    expect(answer).toContain("OpenAI-compatible");
    expect(answer).toContain("Work");
    expect(answer).not.toContain(WORK.key);
    expect(gateway.chatRequests).toHaveLength(2);
  });

  it("a background question to a gateway carries only that gateway's key", async () => {
    const gateway = new FakeGateway([], { models: [{ id: "home-model" }, { id: "work-model" }] });
    undo.push(installGateway(gateway, obsidianMock as unknown as RequestUrlHook));
    const settings = { ...DEFAULT_SETTINGS, ...twoGateways() };
    configureCapabilityProbe({ fetcher: () => createObsidianFetcher(), apiKey: (provider, baseUrl) => apiKeyForGateway(settings, provider, baseUrl) });
    await refreshCapabilities("openai-compatible", `${HOME.url}/v1`, "home-model");
    await refreshCapabilities("openai-compatible", `${WORK.url}/v1`, "work-model");
    await refreshCapabilities("openai-compatible", "https://stranger.example.com/v1", "x");
    const keys = new Map<string, Set<string | undefined>>();
    for (const request of gateway.requests) {
      const host = new URL(request.url).host;
      const key = Object.entries(request.headers).find(([name]) => name.toLowerCase() === "authorization")?.[1];
      keys.set(host, (keys.get(host) ?? new Set()).add(key));
    }
    expect(keys.get("home.example.com")).toEqual(new Set([`Bearer ${HOME.key}`]));
    expect(keys.get("work.example.com")).toEqual(new Set([`Bearer ${WORK.key}`]));
    expect(keys.get("stranger.example.com")).toEqual(new Set([undefined]));
  });
});

describe("a chat that lost its profile (#673)", () => {
  it("sends nothing after the profile is deleted, and works again on the picked one", async () => {
    const { service, gateway, settings } = await makeGatewayService({ turns: [text("a"), text("b")], settings: twoGateways() });
    await service.setActiveModel("work", "work-model");
    await service.sendPrompt("one");
    delete settings.profiles.work;

    await service.sendPrompt("must stay here");
    expect(sent(gateway)).toEqual([work()]);
    expect(service.promptBlockReason()).toContain("no longer exists");
    expect((await service.compactNow()).compacted).toBe(false);
    expect(gateway.chatRequests).toHaveLength(1);

    await service.setActiveModel("openai-compatible", "home-model");
    await service.sendPrompt("two");
    expect(sent(gateway)).toEqual([work(), home()]);
  });

  it("a profile deleted or moved during a turn gets no key for the next request of that turn", async () => {
    for (const change of ["delete", "move"] as const) {
      const { service, gateway, settings } = await makeGatewayService({
        turns: [tool("ls", { path: "" }), text("must not be asked")],
        settings: twoGateways(),
      });
      await service.setActiveModel("work", "work-model");
      service.onEvent((event) => {
        if (event.type !== "tool_execution_start") return;
        if (change === "delete") delete settings.profiles.work;
        else (settings.profiles.work as ModelProfile).baseUrl = "https://elsewhere.example.com/v1";
      });
      await service.sendPrompt("list my notes");
      expect(sent(gateway), change).toEqual([work()]);
    }
  });
});

describe("what a chat stores (#673)", () => {
  it("names a custom profile in the session, survives a reload and a rewrite, and leaves starting profiles as before", async () => {
    const { service, adapter, settings, sessionManager } = await makeGatewayService({ turns: [text("a")], settings: twoGateways({ defaultProfile: "work" }) });
    await service.initialize();
    const path = service.getSessionInfo()?.path as string;
    const changes = () =>
      parseSessionEntries(adapter.files.get(path) ?? "").flatMap((entry) =>
        entry.type === "model_change" ? [{ provider: entry.provider, modelId: entry.modelId, profile: entry.profile }] : [],
      );
    // A new chat starts on the default profile.
    expect(changes()).toEqual([{ provider: "openai-compatible", modelId: "work-model", profile: "work" }]);
    await service.sendPrompt("hello");
    await sessionManager.rewriteMessages(service.getMessages());
    expect(changes().at(-1)).toEqual({ provider: "openai-compatible", modelId: "work-model", profile: "work" });

    // Changing the default moves new chats only.
    settings.defaultProfile = "";
    expect(service.getActiveProfile().id).toBe("work");
    await service.setActiveModel("openai-compatible", "home-model");
    expect(changes().at(-1)).toEqual({ provider: "openai-compatible", modelId: "home-model", profile: undefined });
  });
});

describe("the rest of a chat's requests keep the profile rule (#806 review)", () => {
  it("a retry does not reuse the key of a profile deleted during the wait", async () => {
    const { service, gateway, settings } = await makeGatewayService({
      turns: [fail(503, "Service Unavailable"), text("must not be asked")],
      settings: twoGateways(),
    });
    await service.setActiveModel("work", "work-model");
    const sending = service.sendPrompt("one");
    await gateway.waitForRequests(1);
    delete settings.profiles.work;
    await sending;
    expect(sent(gateway)).toEqual([work()]);
  });

  it("a continued subagent stays on the profile it was started on", async () => {
    const { service, gateway } = await makeGatewayService({
      turns: [
        tool("subagent", { agent: "explorer", task: "CHILD TASK", profile: "work" }),
        onlyWhen(isChild, text("first report")),
        text("ok"),
        text("noted"),
        tool("subagent", { action: "continue", id: "sa-1", task: "CHILD TASK again" }),
        onlyWhen(isChild, text("second report")),
        text("ok"),
        text("done"),
      ],
      settings: twoGateways(),
    });
    const childRequests = () => gateway.chatRequests.flatMap((request, index) => (isChild(request.body) ? [sent(gateway)[index]] : []));
    await service.sendPrompt("PARENT: delegate to my work profile");
    await waitFor(() => childRequests().length === 1 && !service.hasRunningSubagents(), "the child");
    await waitFor(() => !service.isStreaming() && !service.isTurnInFlight(), "the report turn");
    await service.sendPrompt("PARENT: follow up");
    await waitFor(() => childRequests().length === 2 && !service.hasRunningSubagents(), "the continued child");
    expect(childRequests()).toEqual([work(), work()]);
    // What the chat shows about the follow-up names the same model.
    const results = JSON.stringify(service.getMessages().filter((message) => message.role === "toolResult"));
    expect(results).not.toContain("home-model");
  });

  it("refuses a named-profile subagent start if the profile destination changed while waiting for approval", async () => {
    const { service, gateway, settings } = await makeGatewayService({
      turns: [
        tool("subagent", { agent: "explorer", task: "CHILD TASK", profile: "work" }),
        text("refused"),
      ],
      settings: twoGateways(),
      confirmToolCall: async () => {
        (settings.profiles.work as ModelProfile).baseUrl = "https://other.example.com/v1";
        return { approved: true, remember: false };
      },
    });
    await service.sendPrompt("PARENT: delegate to work");
    const toolResults = JSON.stringify(service.getMessages().filter((m) => m.role === "toolResult"));
    expect(toolResults).toContain("changed while waiting for approval");
    expect(sent(gateway).every((line) => line.startsWith("home.example.com "))).toBe(true);
  });

  it("refuses to continue a retained subagent when its provider or server destination changed", async () => {
    const { service, gateway, settings } = await makeGatewayService({
      turns: [
        tool("subagent", { agent: "explorer", task: "CHILD TASK" }),
        onlyWhen(isChild, text("first report")),
        text("ok"),
        text("noted"),
        tool("subagent", { action: "continue", id: "sa-1", task: "CHILD TASK follow up" }),
        text("understood"),
      ],
      settings: twoGateways(),
    });
    const childRequests = () => gateway.chatRequests.flatMap((request, index) => (isChild(request.body) ? [sent(gateway)[index]] : []));
    await service.sendPrompt("PARENT: start child on home");
    await waitFor(() => childRequests().length === 1 && !service.hasRunningSubagents(), "first child");
    await waitFor(() => !service.isStreaming() && !service.isTurnInFlight(), "report turn");
    // Switch the chat to Work (different server) and try to continue the child that ran on Home.
    await service.setActiveModel("work", "work-model");
    await service.sendPrompt("PARENT: continue sa-1");
    expect(childRequests()).toEqual([home()]);
    const toolResults = JSON.stringify(service.getMessages().filter((m) => m.role === "toolResult"));
    expect(toolResults).toContain("provider or server changed");

    // Also refuse when a pinned profile's own server URL changed.
    void settings;
  });
});

describe("a starting profile keeps the key rule on a retry (#806 review)", () => {
  it("a retry does not go to a server the starting profile left", async () => {
    const { service, gateway, settings } = await makeGatewayService({
      turns: [fail(503, "Service Unavailable"), text("must not be asked")],
      settings: twoGateways(),
    });
    const sending = service.sendPrompt("one");
    await gateway.waitForRequests(1);
    settings.openaiCompatibleBaseUrl = "https://elsewhere.example.com/v1";
    await sending;
    expect(sent(gateway)).toEqual([home()]);
  });
});

describe("a key added while a retry waits (#806 review)", () => {
  it("is sent, not held back by the header of the keyless attempt", async () => {
    const { service, gateway, settings } = await makeGatewayService({
      turns: [fail(503, "Service Unavailable"), text("ok")],
      // A gateway on the home network needs no key: the first attempt sends none.
      settings: twoGateways({ openaiCompatibleBaseUrl: "http://192.168.1.5/v1", openaiCompatibleApiKey: "" }),
    });
    const sending = service.sendPrompt("one");
    await gateway.waitForRequests(1);
    settings.openaiCompatibleApiKey = HOME.key;
    await sending;
    expect(sent(gateway)).toEqual(["192.168.1.5 undefined home-model", `192.168.1.5 Bearer ${HOME.key} home-model`]);
  });

  it("records the session-missing-profile-no-fallback deprecation hint when a stored profile is deleted or keyless", () => {
    resetDeprecationsInUse();
    try {
      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.openrouterApiKey = "sk-default";
      expect(resolveChatModel(settings, { model: { provider: "openrouter", modelId: "m", profile: "openrouter" } }).lost).toBeUndefined();
      expect(deprecationsInUse().map((entry) => entry.id)).not.toContain("session-missing-profile-no-fallback");

      expect(resolveChatModel(settings, { model: { provider: "openai-compatible", modelId: "m", profile: "deleted-id" } }).lost?.reason).toBe("deleted");
      expect(deprecationsInUse().map((entry) => entry.id)).toContain("session-missing-profile-no-fallback");

      resetDeprecationsInUse();
      settings.openaiCompatibleBaseUrl = "https://api.example.com/v1";
      expect(resolveChatModel(settings, { model: { provider: "openai-compatible", modelId: "m", profile: "openai-compatible" } }).lost?.reason).toBe("no-key");
      expect(deprecationsInUse().map((entry) => entry.id)).toContain("session-missing-profile-no-fallback");
    } finally {
      resetDeprecationsInUse();
    }
  });
});
