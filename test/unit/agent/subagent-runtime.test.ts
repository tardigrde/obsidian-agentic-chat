import { afterEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import type { App } from "obsidian";
import type { Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { AgentSubagentRuntime } from "../../../src/agent/subagent-runtime";
import { chatModelConfig, type ActiveChatModelContext } from "../../../src/agent/chat-model";
import { resolveChildModel } from "../../../src/agent/child-model";
import { normalizeOpenAICompatibleApiBaseUrl } from "../../../src/llm/models";
import { clearPricingCacheForTests, seedPricingCacheForTests, type CompactModelInfo } from "../../../src/llm/pricing-cache";
import { configureCapabilityProbe, refreshCapabilities, resetCapabilityStoreForTests } from "../../../src/llm/capability-store";
import type { AgentRuntimeResources } from "../../../src/agent/runtime-resources";
import { loadSubagents, type Subagent } from "../../../src/agent/subagents";
import type { ToolArtifactStoreLike } from "../../../src/artifacts/tool-artifact-store";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { FakeApp } from "../../helpers/fake-vault";
import type { WebFetcher } from "../../../src/tools/web-fetch";
import type { AgentToolCallController } from "../../../src/agent/tool-call-controller";
import { setPerToolApproval } from "../../../src/agent/approval";
import type { ScriptGate } from "../../../src/codemode/run-script-tool";

/** Arbitrary dispatch fixture — the name is test data, not a built-in role. */
const SUBAGENT: Subagent = {
  name: "editor",
  description: "Edit notes",
  systemPrompt: "child prompt",
  toolAllowlist: ["read", "write"],
};

function settings(overrides: Partial<AgenticChatSettings> = {}): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    ...overrides,
    approval: { ...DEFAULT_SETTINGS.approval, ...(overrides.approval ?? {}) },
  };
}

function resources(subagents: Subagent[] = [SUBAGENT]): AgentRuntimeResources {
  return {
    skills: [],
    plugins: [],
    subagents,
    instructionsOverlay: "",
    ignoreMatcher: () => false,
    mcpTools: [],
    mcpDiagnostics: [],
  };
}

/** Node has no Web Worker, so the device check is replaced. */
vi.mock("../../../src/codemode/availability", () => ({ codemodeAvailability: () => ({ available: true }), missingEngineGlobals: () => [] }));

const noopWebFetch: WebFetcher = async () => ({ status: 200, text: "", headers: {} });

const noopToolCalls: Pick<AgentToolCallController, "beforeToolCall" | "afterToolCall"> = {
  beforeToolCall: async () => undefined,
  afterToolCall: async () => undefined,
};

const ALLOW_ALL: ScriptGate = {
  gateScriptCall: async () => undefined,
  afterToolCall: async () => undefined,
  declaredToolDecision: () => ({ kind: "allow", by: "settings" }),
  confirmScriptRun: async () => undefined,
};

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

const artifactStore: ToolArtifactStoreLike = {  async writeArtifact(input) {
    return {
      id: "artifact-1",
      label: input.label,
      sourceToolName: input.sourceToolName,
      contentType: input.contentType ?? "text/plain",
      createdAt: "2026-06-27T00:00:00.000Z",
      charLength: input.text.length,
    };
  },
  async readArtifact() {
    return {
      metadata: {
        id: "artifact-1",
        label: "Artifact",
        sourceToolName: "tool",
        contentType: "text/plain",
        createdAt: "2026-06-27T00:00:00.000Z",
        charLength: 4,
      },
      text: "body",
    };
  },
  async listArtifacts() {
    return [
      {
        id: "artifact-1",
        label: "Artifact",
        sourceToolName: "tool",
        contentType: "text/plain",
        createdAt: "2026-06-27T00:00:00.000Z",
        charLength: 4,
      },
    ];
  },
};

function cannedChildStream(text: string): StreamFn {
  return ((model: Model<"openai-completions">) => {
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 2,
        output: 3,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 5,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
    });
    return stream;
  }) as unknown as StreamFn;
}

function makeRuntime(options: {
  settings?: AgenticChatSettings;
  subagents?: Subagent[];
  streamFn?: StreamFn;
  recordUsage?: (usage: { totalTokens: number }) => void;
  webFetch?: WebFetcher;
  artifactStore?: ToolArtifactStoreLike;
  toolCalls?: Pick<AgentToolCallController, "beforeToolCall" | "afterToolCall">;
  writePreviews?: Map<string, string | null>;
  app?: App;
  scriptGate?: () => ScriptGate;
  /** Read on every resources call, so a test can swap in a new matcher like a settings edit does. */
  ignoreMatcher?: () => (path: string) => boolean;
  getActiveModel?: () => ActiveChatModelContext;
} = {}): AgentSubagentRuntime {
  return new AgentSubagentRuntime({
    app: options.app ?? ({ vault: {}, workspace: {} } as unknown as App),
    getSettings: () => options.settings ?? settings(),
    getActiveModel: options.getActiveModel,
    getResources: () => ({ ...resources(options.subagents), ...(options.ignoreMatcher ? { ignoreMatcher: options.ignoreMatcher() } : {}) }),
    buildStreamFn: () => options.streamFn ?? cannedChildStream("ok"),
    recordUsage: (usage) => options.recordUsage?.(usage),
    webFetch: options.webFetch ?? noopWebFetch,
    artifactStore: options.artifactStore,
    writePreviews: options.writePreviews,
    toolCalls: options.toolCalls ?? noopToolCalls,
    scriptGate: options.scriptGate,
  });
}

describe("AgentSubagentRuntime", () => {
  it("builds a child on the parent chat's own provider, model and effort, not the settings default (#782)", () => {
    const base = { ...settings(), provider: "openrouter" as const, openrouterModel: "default/model", thinkingLevel: "off" as const };
    const chat: ActiveChatModelContext = {
      provider: "openai-compatible",
      modelConfig: chatModelConfig(base, "openai-compatible", "chat/model"),
      thinkingLevel: "high",
    };
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat });

    const child = runtime.createChildAgent(SUBAGENT);
    expect(child.state.model.id).toBe("chat/model");
    expect(child.state.model.provider).not.toBe("openrouter");
  });

  it("a continued child runs on the parent turn's model, not the model it was built with (#782)", async () => {
    const base = { ...settings(), provider: "openrouter" as const, openrouterModel: "default/model", thinkingLevel: "off" as const };
    let chat: ActiveChatModelContext = { provider: "openrouter", modelConfig: chatModelConfig(base, "openrouter", "model/a"), thinkingLevel: "off" };
    const seen: string[] = [];
    const inner = cannedChildStream("ok");
    const streamFn = ((model: { id: string }, ...rest: unknown[]) => {
      seen.push(model.id);
      return (inner as unknown as (...args: unknown[]) => unknown)(model, ...rest);
    }) as unknown as StreamFn;
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn });
    const child = runtime.createChildAgent(SUBAGENT);
    await child.prompt("first");
    chat = { provider: "openrouter", modelConfig: chatModelConfig(base, "openrouter", "model/b"), thinkingLevel: "off" };
    await child.prompt("continue");
    expect(seen).toEqual(["model/a", "model/b"]);
  });

  it("records a child write preview in the shared store from the runtime options (A02-M3)", async () => {
    const fake = new FakeApp();
    await fake.vault.create("Notes/Note.md", "v1");
    const writePreviews = new Map<string, string | null>();
    const runtime = makeRuntime({ app: fake as unknown as App, writePreviews });
    const child = runtime.createChildAgent(SUBAGENT);
    const write = child.state.tools.find((tool) => tool.name === "write") as
      | {
          precheck?: (args: unknown, callId?: string) => Promise<unknown>;
          execute: (id: string, params: { path: string; content: string }) => Promise<unknown>;
        }
      | undefined;
    expect(write).toBeDefined();

    await write?.precheck?.({ path: "Notes/Note.md", content: "agent text" }, "c1");
    expect([...writePreviews.values()]).toEqual(["v1"]);

    await write?.execute("c1", { path: "Notes/Note.md", content: "agent text" });
    expect(fake.vault.contentOf("Notes/Note.md")).toBe("agent text");
    expect(writePreviews.size).toBe(0);
  });

  it("creates child agents with subagent prompt, the chat's model, and parent-denied tools stripped", () => {
    const runtime = makeRuntime({
      settings: settings({
        approval: { perTool: { write: "deny" } },
      }),
    });

    const child = runtime.createChildAgent(SUBAGENT);

    expect(child.state.systemPrompt).toContain("child prompt");
    expect(child.state.model.id).toBe(settings().openrouterModel);
    expect(child.state.tools.map((tool) => tool.name).sort()).toEqual(["read"]);
    // The role prompt may name the hidden tool; the child is told it is off (#541).
    expect(child.state.systemPrompt).toContain("The user's approval settings deny write");
  });

  it("a child kept from before an Ignored-paths edit cannot read the newly private note", async () => {
    const fake = new FakeApp();
    await fake.vault.create("Notes/Open.md", "open body");
    await fake.vault.create("Notes/Later.md", "SECRET-BODY");
    // An Ignored-paths edit builds a new matcher; the old closure does not change.
    let matcher = (_path: string) => false;
    const runtime = makeRuntime({ app: fake as unknown as App, ignoreMatcher: () => matcher });
    const child = runtime.createChildAgent(SUBAGENT);
    const read = child.state.tools.find((tool) => tool.name === "read");
    if (!read) throw new Error("the child has no read tool");

    // The note is public while the child is built (and a read of it now would be memoized).
    expect(JSON.stringify(await read.execute("c1", { path: "Notes/Open.md" }))).toContain("open body");

    matcher = (path) => path === "Notes/Later.md";
    const after = await read.execute("c2", { path: "Notes/Later.md" }).catch((error: unknown) => ({ error: String(error) }));
    expect(JSON.stringify(after)).not.toContain("SECRET-BODY");
    expect(JSON.stringify(after)).toMatch(/private/i);
  });

  it("routes child tool calls through parent hooks with per-child call id namespaces", async () => {
    const seen: string[] = [];
    const runtime = makeRuntime({
      toolCalls: {
        beforeToolCall: async (context) => {
          seen.push(`before:${context.toolCall.id}:${context.toolCall.name}:${JSON.stringify(context.args)}`);
          return { block: true, reason: "blocked by child gate" };
        },
        afterToolCall: async (context) => {
          seen.push(`after:${context.toolCall.id}:${context.isError ? "error" : "ok"}`);
          return undefined;
        },
      },
    });

    const firstChild = runtime.createChildAgent(SUBAGENT);
    const secondChild = runtime.createChildAgent(SUBAGENT);
    const beforeContext = {
      toolCall: { type: "toolCall", id: "call_1", name: "write", arguments: { path: "Other/x.md" } },
      args: { path: "Other/x.md" },
    } as unknown as Parameters<NonNullable<typeof firstChild.beforeToolCall>>[0];
    const afterContext = {
      toolCall: { type: "toolCall", id: "call_1", name: "write", arguments: { path: "Other/x.md" } },
      args: { path: "Other/x.md" },
      isError: true,
    } as unknown as Parameters<NonNullable<typeof firstChild.afterToolCall>>[0];

    await expect(firstChild.beforeToolCall?.(beforeContext)).resolves.toEqual({
      block: true,
      reason: "blocked by child gate",
    });
    await expect(secondChild.beforeToolCall?.(beforeContext)).resolves.toEqual({
      block: true,
      reason: "blocked by child gate",
    });
    await expect(firstChild.afterToolCall?.(afterContext)).resolves.toBeUndefined();
    await expect(secondChild.afterToolCall?.(afterContext)).resolves.toBeUndefined();
    expect(seen).toEqual([
      'before:subagent:1:call_1:write:{"path":"Other/x.md"}',
      'before:subagent:2:call_1:write:{"path":"Other/x.md"}',
      "after:subagent:1:call_1:error",
      "after:subagent:2:call_1:error",
    ]);
  });

  it("gives the built-in explorer the vault_inspect tool, so it can list and search the vault", () => {
    const explorer = loadSubagents().find((role) => role.name === "explorer");
    if (!explorer) throw new Error("explorer role missing");
    const runtime = makeRuntime({
      settings: settings({ web: { ...DEFAULT_SETTINGS.web, enabled: true } }),
      subagents: [explorer],
      artifactStore,
    });

    const names = runtime.createChildAgent(explorer).state.tools.map((tool) => tool.name);

    expect(names).toContain("vault_inspect");
    expect(names).toContain("read");
    expect(names).not.toContain("write");
    // A child never prompts the user and never gets a skill reader.
    expect(names).not.toContain("ask_user");
    expect(names).not.toContain("skill");
  });

  it("gives a child run_script only when its role names it, Scripts is on, and it is not denied", () => {
    const explorer = loadSubagents()[0];
    const child = (overrides: Partial<AgenticChatSettings>, role: Subagent = explorer) => {
      const { state } = makeRuntime({ settings: settings(overrides), subagents: [role], scriptGate: () => ALLOW_ALL }).createChildAgent(role);
      return { has: state.tools.some((tool) => tool.name === "run_script"), prompt: state.systemPrompt };
    };
    const on = { experiments: { codemode: true } };

    expect(child(on)).toMatchObject({ has: true, prompt: expect.stringContaining("Scripts: run_script") });
    expect(child({})).toMatchObject({ has: false, prompt: expect.not.stringContaining("run_script") });
    expect(child(on, SUBAGENT).has).toBe(false);
    const denied = structuredClone(settings(on));
    setPerToolApproval(denied.approval, "run_script", "deny");
    expect(child(denied)).toMatchObject({ has: false, prompt: expect.stringContaining("settings deny run_script") });
  });

  it("a continued child loses the Scripts text together with the tool", async () => {
    const role = { ...SUBAGENT, toolAllowlist: ["run_script", "read"] };
    const current = settings({ experiments: { codemode: true } });
    const child = makeRuntime({ settings: current, subagents: [role], scriptGate: () => ALLOW_ALL }).createChildAgent(role);
    await child.prompt("first");
    current.experiments = {};
    await child.prompt("continue");
    expect(child.state.tools.some((tool) => tool.name === "run_script")).toBe(false);
    expect(child.state.systemPrompt).not.toContain("Scripts: run_script");
  });

  it("a child's script cannot name a tool that changes the vault, in YOLO too", async () => {
    const role = { ...SUBAGENT, toolAllowlist: ["run_script", "read", "write"] };
    const runtime = makeRuntime({ settings: settings({ experiments: { codemode: true } }), subagents: [role], scriptGate: () => ALLOW_ALL });
    const script = runtime.createChildAgent(role).state.tools.find((tool) => tool.name === "run_script");

    const result = await script?.execute("c1", { summary: "Write.", tools: ["write"], source: "return 1" });

    expect(JSON.stringify(result)).toContain("NotScriptable: scripts cannot call write.");
  });

  it("never gives a child the diagnostics tool or a way to load it, even when its role names them (#768)", () => {
    const role = { ...SUBAGENT, toolAllowlist: ["diagnostics", "search_tools", "read"] };
    const runtime = makeRuntime({ settings: settings({ experiments: { codemode: true } }), subagents: [role] });

    expect(runtime.createChildAgent(role).state.tools.map((tool) => tool.name)).toEqual(["read"]);
  });

  it("exposes enabled web and artifact lookup tools to allowlisted research children", () => {
    const subagent: Subagent = {
      name: "researcher",
      description: "Research",
      systemPrompt: "research",
      toolAllowlist: ["read", "vault_inspect", "web_search", "fetch_url", "artifact"],
    };
    const runtime = makeRuntime({
      settings: settings({ web: { ...DEFAULT_SETTINGS.web, enabled: true } }),
      subagents: [subagent],
      artifactStore,
    });

    const child = runtime.createChildAgent(subagent);

    expect(child.state.tools.map((tool) => tool.name).sort()).toEqual([
      "artifact",
      "fetch_url",
      "read",
      "vault_inspect",
      "web_search",
    ]);
  });


  it("keeps web tools out of children when web access is disabled", () => {
    const subagent: Subagent = {
      name: "researcher",
      description: "Research",
      systemPrompt: "research",
      toolAllowlist: ["read", "web_search", "fetch_url"],
    };
    const runtime = makeRuntime({ subagents: [subagent] });

    const child = runtime.createChildAgent(subagent);

    expect(child.state.tools.map((tool) => tool.name).sort()).toEqual(["read"]);
  });

  it("creates a parent subagent tool wired to child creation and usage accounting", async () => {
    const usages: number[] = [];
    const runtime = makeRuntime({
      subagents: [{ ...SUBAGENT, name: "researcher", toolAllowlist: [] }],
      streamFn: cannedChildStream("child result"),
      recordUsage: (usage) => usages.push(usage.totalTokens),
    });

    const result = await runtime.createTool().execute("call-1", { agent: "researcher", task: "inspect notes" });

    // U5 #1: the call returns at once; the child's usage counts when its model call ends.
    expect(JSON.stringify(result.content)).toContain('Started subagent \\"researcher\\" as sa-1');
    await vi.waitFor(() => expect(usages).toEqual([5]));
  });
});

describe("AgentSubagentRuntime: a child gets no skill list", () => {
  it("ignores a skill allowlist entry and falls back to read-only vault tools", () => {
    const runtime = makeRuntime();
    const child = runtime.createChildAgent({ ...SUBAGENT, toolAllowlist: ["skill"] });
    const names = child.state.tools.map((tool) => tool.name);
    expect(names).not.toContain("skill");
    expect(names).toContain("read");
    expect(names).toContain("vault_inspect");
  });
});

describe("AgentSubagentRuntime: the child prompt (U5 #6)", () => {
  it("gives a child the trust boundary and the vault's standing instructions, not only its role prompt", () => {
    const runtime = new AgentSubagentRuntime({
      app: { vault: {}, workspace: {} } as unknown as App,
      getSettings: () => settings(),
      getResources: () => ({ ...resources(), instructionsOverlay: "Vault rules: never open shared/." }),
      buildStreamFn: () => cannedChildStream("ok"),
      recordUsage: () => undefined,
      webFetch: noopWebFetch,
      toolCalls: noopToolCalls,
    });
    const prompt = runtime.createChildAgent(SUBAGENT).state.systemPrompt;
    expect(prompt).toContain("child prompt");
    expect(prompt).toContain("Vault rules: never open shared/.");
    expect(prompt).toMatch(/untrusted DATA/);
    expect(prompt.indexOf("child prompt")).toBeLessThan(prompt.indexOf("Vault rules"));
  });
});

function catalogRow(id: string, overrides: Partial<CompactModelInfo> = {}): CompactModelInfo {
  return { id, n: id, c: 128_000, m: 8_192, pi: 0, po: 0, pr: 0, pw: 0, t: 1, re: 1, tlm: null, im: 1, ...overrides };
}

function recordingStream(text: string, seen: Array<{ model: string; reasoning: unknown }>): StreamFn {
  const inner = cannedChildStream(text);
  return ((model: { id: string }, ...rest: unknown[]) => {
    const options = rest[1] as { reasoning?: unknown } | undefined;
    seen.push({ model: model.id, reasoning: options?.reasoning });
    return (inner as unknown as (...args: unknown[]) => unknown)(model, ...rest);
  }) as unknown as StreamFn;
}

describe("AgentSubagentRuntime: per-call model and effort (S6, SUB-11)", () => {
  afterEach(() => {
    clearPricingCacheForTests();
    resetCapabilityStoreForTests();
  });

  function openRouterChat(thinkingLevel: "low" | "high" = "low") {
    const base = {
      ...settings(),
      provider: "openrouter" as const,
      openrouterModel: "vendor/model-a",
      thinkingLevel,
    };
    const chat: ActiveChatModelContext = {
      provider: "openrouter",
      modelConfig: chatModelConfig(base, "openrouter", "vendor/model-a"),
      thinkingLevel,
    };
    return { base, chat };
  }

  it("starts a child with the requested model and effort from the chat's provider, and saves them on the run", async () => {
    seedPricingCacheForTests({
      "vendor/model-a": catalogRow("vendor/model-a", { tlm: { off: "none", low: "low", high: "high" } as never }),
      "vendor/model-b": catalogRow("vendor/model-b", { tlm: { off: "none", low: "low", high: "high" } as never }),
    });
    const { base, chat } = openRouterChat("low");
    const seen: Array<{ model: string; reasoning: unknown }> = [];
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn: recordingStream("ok", seen) });

    const started = await runtime.createTool().execute(
      "call-1",
      { agent: "editor", task: "t", model: "vendor/model-b", effort: "high" } as never,
      undefined,
    );

    expect((started.details as { children: Array<Record<string, unknown>> }).children[0]).toMatchObject({
      model: "vendor/model-b",
      effort: "high",
    });
    await vi.waitFor(() => expect(runtime.registry.runningCount).toBe(0));
    expect(seen).toEqual([{ model: "vendor/model-b", reasoning: "high" }]);
  });

  it("without model or effort uses the chat's model and effort, and records them", async () => {
    seedPricingCacheForTests({
      "vendor/model-a": catalogRow("vendor/model-a", { tlm: { off: "none", low: "low", high: "high" } as never }),
    });
    const { base, chat } = openRouterChat("low");
    const seen: Array<{ model: string; reasoning: unknown }> = [];
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn: recordingStream("ok", seen) });

    const started = await runtime.createTool().execute("call-1", { agent: "editor", task: "t" } as never, undefined);

    expect((started.details as { children: Array<Record<string, unknown>> }).children[0]).toMatchObject({
      model: "vendor/model-a",
      effort: "low",
    });
    await vi.waitFor(() => expect(runtime.registry.runningCount).toBe(0));
    expect(seen).toEqual([{ model: "vendor/model-a", reasoning: "low" }]);
  });

  it("rejects a model with another provider's prefix, and starts no child", async () => {
    seedPricingCacheForTests({ "vendor/model-a": catalogRow("vendor/model-a") });
    const { base, chat } = openRouterChat("low");
    const seen: Array<{ model: string; reasoning: unknown }> = [];
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn: recordingStream("ok", seen) });

    await expect(
      runtime.createTool().execute("call-1", { agent: "editor", task: "t", model: "ollama/llama3" } as never, undefined),
    ).rejects.toThrow(/provider|ollama/i);

    expect(runtime.registry.runningCount).toBe(0);
    expect(seen).toEqual([]);
  });

  it("F1: accepts free-form provider-prefixed ids on an openai-compatible gateway, but keeps the check elsewhere", async () => {
    const base = {
      ...settings(),
      provider: "openai-compatible" as const,
      openaiCompatibleBaseUrl: "https://gateway.example/v1",
      openaiCompatibleApiKey: "key",
      openaiCompatibleModel: "known-model",
      thinkingLevel: "low" as const,
    };
    const chat: ActiveChatModelContext = {
      provider: "openai-compatible",
      modelConfig: chatModelConfig(base, "openai-compatible", "known-model"),
      thinkingLevel: "low",
    };
    const seen: Array<{ model: string; reasoning: unknown }> = [];
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn: recordingStream("ok", seen) });
    for (const model of ["ollama/llama3", "openrouter/auto"]) {
      const started = await runtime.createTool().execute(
        `call-${model}`,
        { agent: "editor", task: "t", model } as never,
        undefined,
      );
      expect((started.details as { children: Array<Record<string, unknown>> }).children[0]).toMatchObject({ model });
      await vi.waitFor(() => expect(runtime.registry.runningCount).toBe(0));
    }
    expect(seen.map((entry) => entry.model)).toEqual(["ollama/llama3", "openrouter/auto"]);

    const ollamaBase = { ...base, provider: "ollama" as const, ollamaBaseUrl: "http://127.0.0.1:11434" };
    const ollamaChat: ActiveChatModelContext = {
      provider: "ollama",
      modelConfig: chatModelConfig(ollamaBase, "ollama", "llama3"),
      thinkingLevel: "low",
    };
    expect(() => resolveChildModel(ollamaChat, { model: "openrouter/auto" })).toThrow(/provider|openrouter/i);
  });

  it("rejects an unknown OpenRouter model when the local catalog is loaded", async () => {
    seedPricingCacheForTests({ "vendor/model-a": catalogRow("vendor/model-a") });
    const { base, chat } = openRouterChat("low");
    const seen: Array<{ model: string; reasoning: unknown }> = [];
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn: recordingStream("ok", seen) });

    await expect(
      runtime.createTool().execute("call-1", { agent: "editor", task: "t", model: "vendor/unknown" } as never, undefined),
    ).rejects.toThrow(/unknown|catalog/i);

    expect(runtime.registry.runningCount).toBe(0);
    expect(seen).toEqual([]);
  });

  it("rejects an effort the model does not offer, and starts no child", async () => {
    seedPricingCacheForTests({
      "vendor/model-a": catalogRow("vendor/model-a", { tlm: { off: "none", low: "low", high: "high" } as never }),
    });
    const { base, chat } = openRouterChat("low");
    const seen: Array<{ model: string; reasoning: unknown }> = [];
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn: recordingStream("ok", seen) });

    await expect(
      runtime.createTool().execute("call-1", { agent: "editor", task: "t", effort: "max" } as never, undefined),
    ).rejects.toThrow(/effort/i);

    expect(runtime.registry.runningCount).toBe(0);
    expect(seen).toEqual([]);
  });

  it("rejects an unknown model when the gateway's model list is cached locally", async () => {
    const base = {
      ...settings(),
      provider: "openai-compatible" as const,
      openaiCompatibleBaseUrl: "https://gateway.example/v1",
      openaiCompatibleApiKey: "key",
      openaiCompatibleModel: "known-model",
      thinkingLevel: "low" as const,
    };
    const fetcher = async (request: { url: string }) => {
      if (new URL(request.url).pathname === "/v1/models") {
        return { status: 200, text: JSON.stringify({ data: [{ id: "known-model" }] }), headers: {} };
      }
      return { status: 404, text: "", headers: {} };
    };
    configureCapabilityProbe({ fetcher: () => fetcher as never, apiKey: () => "key" });
    await refreshCapabilities(
      "openai-compatible",
      normalizeOpenAICompatibleApiBaseUrl(base.openaiCompatibleBaseUrl, base.openaiCompatibleApiFormat),
      "known-model",
    );
    const chat: ActiveChatModelContext = {
      provider: "openai-compatible",
      modelConfig: chatModelConfig(base, "openai-compatible", "known-model"),
      thinkingLevel: "low",
    };
    const seen: Array<{ model: string; reasoning: unknown }> = [];
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat, streamFn: recordingStream("ok", seen) });

    await expect(
      runtime.createTool().execute("call-1", { agent: "editor", task: "t", model: "unknown-model" } as never, undefined),
    ).rejects.toThrow(/model list|gateway|unknown/i);

    expect(runtime.registry.runningCount).toBe(0);
    expect(seen).toEqual([]);
  });

  it("tells the main agent to keep the default model and effort unless the user asks", () => {
    const { base, chat } = openRouterChat("low");
    const runtime = makeRuntime({ settings: base, getActiveModel: () => chat });
    const description = runtime.createTool().description;
    expect(description).toMatch(/keep the default/i);
    expect(description).toMatch(/only when the user asks/i);
  });
});
