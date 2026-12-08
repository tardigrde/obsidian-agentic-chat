import { describe, expect, it } from "vitest";
import { type App } from "obsidian";
import { type Model, type TranscriptContext, getCurrentTools } from "@earendil-works/pi-ai";
import { type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import { AgentService } from "../../../src/agent/agent-service";
import { type AskUserRequest } from "../../../src/tools/ask-user-tool";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { type WebFetcher, type WebHttpRequest } from "../../../src/tools/web-fetch";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { cannedStreamFn, scriptedStreamFn, controlledStreamFn, waitFor, persistedMessageRoles, makeService, minimalApp, vaultBackedApp } from "../../support/agent-service-harness";

describe("AgentService", () => {
  it("runs a prompt, exposes the transcript, and tracks usage", async () => {
    const { service } = makeService(cannedStreamFn("Hello from the agent."));
    await service.sendPrompt("Say hello");

    const roles = service.getMessages().map((message) => message.role);
    expect(roles).toEqual(["user", "assistant"]);
    expect(service.getSessionUsage().totalTokens).toBe(12);
    expect(service.getError()).toBeUndefined();
    expect(service.isStreaming()).toBe(false);
  });

  it("exports opt-in observability traces through the injected fetcher", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher: WebFetcher = async (request) => {
      requests.push(request);
      return { status: 200, text: "", headers: {} };
    };
    const { service, settings } = makeService(cannedStreamFn("Hello from the agent."), async () => ({ approved: true, remember: false }), minimalApp(), undefined, fetcher);
    settings.observability = {
      ...DEFAULT_SETTINGS.observability,
      enabled: true,
      backend: "otlp",
      endpoint: "https://otel.corp.example/v1/traces",
      payloadMode: "metadata",
    };

    await service.sendPrompt("Say hello with private text");
    await waitFor(() => requests.length === 1, "observability export");

    expect(requests[0].url).toBe("https://otel.corp.example/v1/traces");
    const body = JSON.parse(requests[0].body ?? "{}") as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }> };
    expect(body.resourceSpans[0].scopeSpans[0].spans.map((span) => span.name)).toContain("agentic.turn");
    expect(body.resourceSpans[0].scopeSpans[0].spans.map((span) => span.name)).toContain("llm.generation");
    expect(JSON.stringify(body)).not.toContain("private text");
    await waitFor(
      () => service.getRuntimeDiagnostics().observability.exportHealth.successfulExports === 1,
      "observability health",
    );
    expect(service.getRuntimeDiagnostics().observability.exportHealth).toMatchObject({
      attemptedExports: 1,
      successfulExports: 1,
      failedExports: 0,
      lastStatus: 200,
    });
  });

  it("applies a one-shot model override to the next prompt only, then reverts", async () => {
    const seen: string[] = [];
    const base = cannedStreamFn("ok");
    const streamFn: StreamFn = ((model: Model<"openai-completions">, context: unknown, options: unknown) => {
      seen.push(model.id);
      return (base as (...args: unknown[]) => unknown)(model, context, options);
    }) as unknown as StreamFn;
    const { service, settings } = makeService(streamFn);

    service.setModelOverride("anthropic/claude-3.5-sonnet");
    expect(service.getModelOverride()).toBe("anthropic/claude-3.5-sonnet");
    expect(service.getActiveModelId()).toBe("anthropic/claude-3.5-sonnet");
    await service.sendPrompt("first");
    // The override was consumed by the turn it was set for.
    expect(service.getModelOverride()).toBeNull();
    expect(service.getActiveModelId()).toBe(settings.openrouterModel);

    await service.sendPrompt("second");
    expect(seen).toEqual(["anthropic/claude-3.5-sonnet", settings.openrouterModel]);
  });

  it("keeps two tab services over one sessions dir independent", async () => {
    // Mirrors the C3 tab model: each tab is its own AgentService with its own
    // session manager, but they share the plugin's sessions directory.
    const adapter = new MemoryAdapter();
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const makeTab = () =>
      new AgentService({
        app: { vault: { on: () => ({}), offref: () => {} }, workspace: {} } as unknown as App,
        getSettings: () => settings,
        sessionManager: new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry()),
        confirmToolCall: async () => ({ approved: true, remember: false }),
        streamFn: cannedStreamFn("reply"),
      });

    const tab1 = makeTab();
    await tab1.sendPrompt("first tab message");

    const tab2 = makeTab();
    await tab2.newSession(); // a new tab is always a fresh session, not a continuation
    await tab2.sendPrompt("second tab message");

    // Two distinct session files, each holding only its own conversation.
    const files = [...adapter.files.keys()].filter((path) => path.endsWith(".jsonl"));
    expect(files.length).toBe(2);
    const contents = files.map((path) => adapter.files.get(path) as string);
    expect(contents.some((c) => c.includes("first tab message") && !c.includes("second tab message"))).toBe(true);
    expect(contents.some((c) => c.includes("second tab message") && !c.includes("first tab message"))).toBe(true);
    expect(tab1.getMessages().map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(tab2.getMessages().map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("persists the conversation to a JSONL session file", async () => {
    const { service, adapter } = makeService(cannedStreamFn("Persisted reply."));
    await service.sendPrompt("Remember this");

    const sessionFile = [...adapter.files.keys()].find((path) => path.endsWith(".jsonl"));
    expect(sessionFile).toBeDefined();
    const entries = parseSessionEntries(adapter.files.get(sessionFile as string) as string);
    const messageEntries = entries.filter((entry) => entry.type === "message");
    expect(messageEntries).toHaveLength(2);
  });

  it("initialize continues the most recent persisted session", async () => {
    const first = makeService(cannedStreamFn("Persisted first reply."));
    await first.service.sendPrompt("first persisted prompt");
    const firstPath = first.service.getSessionInfo()?.path;
    expect(firstPath).toBeDefined();

    const secondSessionManager = new ObsidianSessionManager(first.adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const second = new AgentService({
      app: minimalApp(),
      getSettings: () => first.settings,
      sessionManager: secondSessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: cannedStreamFn("unused"),
    });

    await second.initialize();
    expect(second.getSessionInfo()?.path).toBe(firstPath);
    expect(second.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(second.getMessages().some((message) => JSON.stringify(message).includes("first persisted prompt"))).toBe(true);
  });

  it("does not send a prompt prepared against a different session token", async () => {
    const controlled = controlledStreamFn(["late answer"]);
    const { service } = makeService(controlled.streamFn);

    await service.initialize();
    const sessionToken = service.getSessionToken();
    await service.newSession();
    await service.sendPrompt("stale prompt", undefined, sessionToken);

    expect(controlled.runs).toHaveLength(0);
    expect(service.getError()).toMatch(/session changed while preparing this turn/i);
    expect(service.getMessages()).toEqual([]);
  });

  it("a new session drops retained subagents, so continue cannot reach the old conversation", async () => {
    const { service } = makeService(controlledStreamFn([]).streamFn);
    await service.initialize();
    const registry = (service as unknown as { subagents: { registry: { retain(e: unknown): void; retainedCount: number } } })
      .subagents.registry;
    registry.retain({ id: "sa-1", agent: "explorer", child: {} });
    expect(registry.retainedCount).toBe(1);
    await service.newSession();
    expect(registry.retainedCount).toBe(0);
  });

  it("refreshes resources and tool registration before each prompt", async () => {
    const seenTools: string[][] = [];
    const base = cannedStreamFn("ok");
    // pi 1.0.0 hands stream functions a `TranscriptContext`: the tool set is
    // replayed out of the transcript's system messages rather than read from
    // a `context.tools` field.
    const streamFn: StreamFn = ((model: Model<"openai-completions">, context: TranscriptContext, options: unknown) => {
      seenTools.push(getCurrentTools(context.messages).map((tool) => tool.name).sort());
      return (base as (...args: unknown[]) => unknown)(model, context, options);
    }) as unknown as StreamFn;
    const { service, settings } = makeService(streamFn);

    settings.web = { ...settings.web, enabled: false };
    await service.sendPrompt("without web");
    settings.web = { ...settings.web, enabled: true };
    await service.sendPrompt("with web");

    expect(seenTools[0]).not.toContain("web_search");
    expect(seenTools[0]).not.toContain("fetch_url");
    expect(seenTools[1]).toContain("web_search");
    expect(seenTools[1]).toContain("fetch_url");
  });

  it("runs ask_user through the registered UI handler and continues", async () => {
    const streamFn = scriptedStreamFn([
      {
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "ask_user",
            arguments: { question: "Which folder should I use?", choices: ["Notes", "Archive"] },
          },
        ],
        stopReason: "toolUse",
      },
      { content: [{ type: "text", text: "I will use Notes." }], stopReason: "stop" },
    ]);
    let asked: AskUserRequest | undefined;
    const { service } = makeService(streamFn, async () => ({ approved: true, remember: false }), minimalApp(), async (request) => {
      asked = request;
      return "Notes";
    });

    await service.sendPrompt("Organize this note");

    expect(asked).toEqual({ question: "Which folder should I use?", choices: ["Notes", "Archive"] });
    const toolResult = service.getMessages().find((message) => message.role === "toolResult") as
      | { role: "toolResult"; isError: boolean; content: Array<{ type: string; text?: string }> }
      | undefined;
    expect(toolResult?.isError).toBe(false);
    expect((toolResult?.content ?? []).map((block) => block.text ?? "").join("")).toContain("User answered: Notes");
    expect(service.getMessages().filter((message) => message.role === "assistant")).toHaveLength(2);
  });

  it("clears session-local undo state when starting a new session", async () => {
    const { app, vault } = vaultBackedApp();
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "Undo/New.md", content: "created" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Wrote it." }], stopReason: "stop" },
    ]);
    const { service } = makeService(streamFn, async () => ({ approved: true, remember: false }), app);

    await service.sendPrompt("create undoable note");
    expect(vault.contentOf("Undo/New.md")).toBe("created");
    expect(service.canUndo()).toBe(true);

    await service.newSession();
    expect(service.canUndo()).toBe(false);
    expect(await service.undoLastChange()).toBe("Nothing to undo.");
  });

  // pi 1.5.0 only emits system messages when the tool set changes; the seeded
  // prompt is never persisted. Toggle web tools between prompts to exercise the
  // real tool-change delta path.
  it("keeps pi's system-context messages out of the session file", async () => {
    const { adapter, service, settings } = makeService(scriptedStreamFn([
      { content: [{ type: "text", text: "Reply." }], stopReason: "stop" },
      { content: [{ type: "text", text: "Reply again." }], stopReason: "stop" },
    ]));
    // Pin the premise: toggling web tools must actually emit pi's tool-change
    // system message. Without this assertion the persistence checks below pass
    // vacuously if pi stops emitting the delta.
    const systemMessages: AgentMessage[] = [];
    const offEvent = service.onEvent((event) => {
      if (event.type === "message_end" && event.message.role === "system") {
        systemMessages.push(event.message);
      }
    });

    settings.web = { ...settings.web, enabled: false };
    await service.sendPrompt("without web");
    settings.web = { ...settings.web, enabled: true };
    await service.sendPrompt("with web");
    offEvent();

    expect(systemMessages.length).toBeGreaterThan(0);
    expect(
      systemMessages.some(
        (message) => message.role === "system" && (message.toolsAdded?.length ?? 0) > 0,
      ),
    ).toBe(true);
    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(await persistedMessageRoles(adapter, service)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("clears session-local state when loading another session", async () => {
    const { app, vault } = vaultBackedApp();
    const streamFn = scriptedStreamFn([
      { content: [{ type: "text", text: "First session reply." }], stopReason: "stop" },
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "Undo/Load.md", content: "created" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Wrote it." }], stopReason: "stop" },
    ]);
    const { service, adapter } = makeService(streamFn, async () => ({ approved: true, remember: false }), app);

    await service.sendPrompt("keep this session");
    const firstPath = service.getSessionInfo()?.path as string;
    expect(parseSessionEntries(adapter.files.get(firstPath) as string).filter((entry) => entry.type === "message")).toHaveLength(2);

    await service.newSession();
    await service.sendPrompt("create undoable note before loading");
    expect(vault.contentOf("Undo/Load.md")).toBe("created");
    expect(service.canUndo()).toBe(true);

    await service.loadSession(firstPath);
    expect(service.getMessages().some((message) => JSON.stringify(message).includes("keep this session"))).toBe(true);
    expect(service.canUndo()).toBe(false);
    expect(await service.undoLastChange()).toBe("Nothing to undo.");

    await service.sendPrompt("continue loaded session");
    const messageEntries = parseSessionEntries(adapter.files.get(firstPath) as string).filter((entry) => entry.type === "message");
    expect(messageEntries).toHaveLength(4);
    expect(messageEntries.filter((entry) => JSON.stringify(entry.message).includes("keep this session"))).toHaveLength(1);
  });

  it("clears session-local undo state when truncating messages", async () => {
    const { app, vault } = vaultBackedApp();
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "Undo/Rewind.md", content: "created" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Wrote it." }], stopReason: "stop" },
    ]);
    const { service } = makeService(streamFn, async () => ({ approved: true, remember: false }), app);

    await service.sendPrompt("create undoable note");
    expect(vault.contentOf("Undo/Rewind.md")).toBe("created");
    expect(service.canUndo()).toBe(true);

    await service.truncateMessages(1);
    expect(service.getMessages().map((message) => message.role)).toEqual(["user"]);
    expect(service.canUndo()).toBe(false);
    expect(await service.undoLastChange()).toBe("Nothing to undo.");
  });

  it("records prompt run errors and consumes overrides for the attempted turn", async () => {
    const failingStream: StreamFn = (() => {
      throw new Error("stream failed");
    }) as unknown as StreamFn;
    const { service, settings } = makeService(failingStream);

    service.setModelOverride("anthropic/claude-3.5-sonnet");
    await service.sendPrompt("fail");

    expect(service.getError()).toBe("stream failed");
    expect(service.getModelOverride()).toBeNull();
    expect(service.getActiveModelId()).toBe(settings.openrouterModel);
    expect(service.getActiveThinkingLevel()).toBe(settings.thinkingLevel);
  });

  it("reports a friendly error when no API key is configured", async () => {
    const { service, settings } = makeService(cannedStreamFn("unused"));
    settings.openrouterApiKey = "";
    service.setModelOverride("anthropic/claude-3.5-sonnet");

    await service.sendPrompt("Hi");

    expect(service.getError()).toMatch(/API key/);
    expect(service.getMessages()).toHaveLength(0);
    expect(service.getModelOverride()).toBe("anthropic/claude-3.5-sonnet");
  });
});
