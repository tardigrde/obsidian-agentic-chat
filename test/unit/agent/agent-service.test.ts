import { describe, expect, it, vi } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { AgentService } from "../../../src/agent/agent-service";
import type { AgentCompactionRuntime } from "../../../src/agent/compaction-runtime";
import { STOPPED_APPROVAL_REASON, type UserApprovalChoice } from "../../../src/agent/tool-call-controller";
import type { AskUserHandler, AskUserRequest } from "../../../src/tools/ask-user-tool";
import { isSummaryMessage } from "../../../src/agent/compaction";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import type { AgentMode } from "../../../src/agent/modes";
import type { WebFetcher, WebHttpRequest } from "../../../src/tools/web-fetch";
import { parseSessionEntries, serializeSessionEntries } from "../../../src/session/jsonl";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { FakeVault } from "../../helpers/fake-vault";


/** Stream function that returns a fixed assistant reply without any network. */
function cannedStreamFn(text: string): StreamFn {
  return ((model: Model<"openai-completions">) => {
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 5,
        output: 7,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 12,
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

/** Stream function that scripts one assistant message per agent turn. */
function scriptedStreamFn(
  turns: Array<{ content: AssistantMessage["content"]; stopReason: "stop" | "toolUse" }>,
): StreamFn {
  let turn = 0;
  return ((model: Model<"openai-completions">) => {
    const stream = createAssistantMessageEventStream();
    const spec = turns[Math.min(turn, turns.length - 1)];
    turn += 1;
    const message = {
      role: "assistant" as const,
      content: spec.content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: spec.stopReason,
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: spec.stopReason, message });
      stream.end(message);
    });
    return stream;
  }) as unknown as StreamFn;
}

/** Scripts one assistant message per turn, each carrying a USD cost. */
function scriptedCostStreamFn(
  turns: Array<{ content: AssistantMessage["content"]; stopReason: "stop" | "toolUse"; costTotal: number }>,
): StreamFn {
  let turn = 0;
  return ((model: Model<"openai-completions">, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    // Like a real request: a signal that is already aborted sends nothing, costs nothing, and
    // ends as an aborted reply with the raw `throwIfAborted` text.
    if (options?.signal?.aborted) {
      const aborted = {
        role: "assistant" as const,
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "aborted" as const,
        errorMessage: "Failed to execute 'throwIfAborted' on 'AbortSignal': signal is aborted without reason",
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "aborted", error: aborted });
        stream.end(aborted);
      });
      return stream;
    }
    const spec = turns[Math.min(turn, turns.length - 1)];
    turn += 1;
    const message = {
      role: "assistant" as const,
      content: spec.content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: spec.costTotal },
      },
      stopReason: spec.stopReason,
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: spec.stopReason, message });
      stream.end(message);
    });
    return stream;
  }) as unknown as StreamFn;
}

interface ControlledStreamRun {
  context: TranscriptContext;
  finish: () => void;
}

function controlledStreamFn(
  responses: string[],
  costTotal = 0,
): { streamFn: StreamFn; runs: ControlledStreamRun[] } {
  const runs: ControlledStreamRun[] = [];
  const streamFn = ((model: Model<"openai-completions">, context: TranscriptContext, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    const responseText = responses[Math.min(runs.length, responses.length - 1)] ?? "";
    const message = assistantMessage(model, responseText, "stop", costTotal);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      const aborted = {
        ...message,
        content: [],
        stopReason: "aborted" as const,
        errorMessage: "Request was aborted",
      };
      stream.push({ type: "error", reason: "aborted", error: aborted });
      stream.end(aborted);
    };
    runs.push({ context, finish });
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    return stream;
  }) as unknown as StreamFn;
  return { streamFn, runs };
}

function assistantMessage(
  model: Model<"openai-completions">,
  text: string,
  stopReason: AssistantMessage["stopReason"],
  costTotal = 0,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal } },
    stopReason,
    timestamp: Date.now(),
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function userTexts(messages: readonly AgentMessage[]): string[] {
  return messages
    .filter((message): message is Extract<AgentMessage, { role: "user" }> => message.role === "user")
    .map((message) => contentText(message.content));
}

function contentText(content: Extract<AgentMessage, { role: "user" }>["content"]): string {
  if (typeof content === "string") return content;
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

async function persistedMessageRoles(adapter: MemoryAdapter, service: AgentService): Promise<string[]> {
  const path = service.getSessionInfo()?.path;
  if (!path) throw new Error("No active session path.");
  const entries = parseSessionEntries(await adapter.read(path));
  return entries.filter((entry) => entry.type === "message").map((entry) => entry.message.role);
}

async function persistedActionAuditEvents(adapter: MemoryAdapter, service: AgentService) {
  const path = service.getSessionInfo()?.path;
  if (!path) throw new Error("No active session path.");
  return parseSessionEntries(await adapter.read(path))
    .filter((entry) => entry.type === "action_audit")
    .map((entry) => entry.event);
}

function makeService(
  streamFn: StreamFn,
  confirmToolCall: () => Promise<UserApprovalChoice> = async () => ({ approved: true, remember: false }),
  app: App = minimalApp(),
  askUser?: AskUserHandler,
  observabilityFetch?: WebFetcher,
  saveSettings?: () => Promise<void>,
): {
  service: AgentService;
  adapter: MemoryAdapter;
  settings: AgenticChatSettings;
  sessionManager: ObsidianSessionManager;
  setMode: (mode: AgentMode) => void;
} {
  const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
  let mode: AgentMode = "safe";
  const adapter = new MemoryAdapter();
  const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  const service = new AgentService({
    app,
    getSettings: () => settings,
    getMode: () => mode,
    sessionManager,
    confirmToolCall,
    askUser,
    streamFn,
    observabilityFetch,
    saveSettings,
  });
  return { service, adapter, settings, sessionManager, setMode: (next) => { mode = next; } };
}

function minimalApp(): App {
  return { vault: { on: () => ({}), offref: () => {}, getAbstractFileByPath: () => null, getAllLoadedFiles: () => [] }, workspace: {} } as unknown as App;
}

function vaultBackedApp(): { app: App; vault: FakeVault } {
  const vault = new FakeVault() as FakeVault & {
    getFolderByPath: (path: string) => TFolder | null;
    on: () => Record<string, never>;
    offref: () => void;
  };
  vault.getFolderByPath = (path) => {
    const entry = vault.getAbstractFileByPath(path);
    return entry instanceof TFolder ? entry : null;
  };
  vault.on = () => ({});
  vault.offref = () => {};
  return {
    app: {
      vault,
      workspace: {},
      fileManager: {
        trashFile: async (file: TFile) => vault.trash(file),
      },
    } as unknown as App,
    vault,
  };
}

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

  it("sends a denial result back to the model when the user declines a tool call", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "note.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Understood, I won't write it." }], stopReason: "stop" },
    ]);
    const { service } = makeService(streamFn, async () => ({ approved: false, remember: false }));
    await service.sendPrompt("Create note.md");

    const messages = service.getMessages();
    const toolResult = messages.find((message) => message.role === "toolResult") as
      | { role: "toolResult"; isError: boolean; content: Array<{ type: string; text?: string }> }
      | undefined;
    expect(toolResult).toBeDefined();
    expect(toolResult?.isError).toBe(true);
    const resultText = (toolResult?.content ?? []).map((block) => block.text ?? "").join("");
    expect(resultText).toMatch(/declined/i);
    // The model received the denial and produced a follow-up turn.
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(2);
  });

  it("does not execute prepared sibling tool calls after the user stops a batch", async () => {
    const streamFn = scriptedStreamFn([
      {
        content: [
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "Other/first.md" } },
          { type: "toolCall", id: "call-2", name: "read", arguments: { path: "Other/second.md" } },
        ],
        stopReason: "toolUse",
      },
      { content: [{ type: "text", text: "follow-up turn must not run" }], stopReason: "stop" },
    ]);
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Other");
    await vault.create("Other/first.md", "first file body");
    await vault.create("Other/second.md", "second file body");
    let confirmCalls = 0;
    const { service, settings, setMode } = makeService(
      streamFn,
      async () => {
        confirmCalls += 1;
        if (confirmCalls === 1) return { approved: true, remember: false };
        return { approved: false, remember: false, reason: STOPPED_APPROVAL_REASON, stopped: true };
      },
      app,
    );
    // An explicit per-tool ask gates both reads, so the prepared siblings run in parallel.
    setMode("safe");
    settings.approval = { mutating: "ask", perTool: { read: "ask" } };

    await service.sendPrompt("read two files");

    expect(confirmCalls).toBe(2);
    const toolResults = service.getMessages().filter((message) => message.role === "toolResult");
    // pi records aborted results for prepared calls instead of dropping them;
    // neither sibling may carry a successful read payload.
    expect(toolResults).toHaveLength(2);
    for (const result of toolResults) {
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain("Operation aborted");
      expect(JSON.stringify(result)).not.toContain("first file body");
    }
    expect(service.getMessages().filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it("loop guard soft-stops after 4 identical scripted tool batches and appends a plain-text message", async () => {
    const toolTurn: { content: AssistantMessage["content"]; stopReason: "stop" | "toolUse" } = {
      content: [{ type: "toolCall", id: "call-loop", name: "write", arguments: { path: "loop.md", content: "x" } }],
      stopReason: "toolUse",
    };
    // The 5th scripted turn ("final answer") must never be requested: the guard
    // stops the run after the 4th identical batch.
    const streamFn = scriptedStreamFn([
      toolTurn,
      toolTurn,
      toolTurn,
      toolTurn,
      { content: [{ type: "text", text: "final answer" }], stopReason: "stop" },
    ]);
    const { service, settings, adapter } = makeService(streamFn, async () => ({ approved: true, remember: false }));
    // Per-tool deny blocks every scripted write without an approval card; the denial
    // text is identical each time, so the batches hash identically.
    settings.approval = { mutating: "allow", perTool: { write: "deny" } };
    await service.sendPrompt("Loop please");

    const assistants = service.getMessages().filter((message) => message.role === "assistant");
    // 4 scripted tool turns + loop-guard note appended to live context so retry sees why it stopped.
    expect(assistants).toHaveLength(5);
    expect(JSON.stringify(assistants[4].content)).toMatch(/Loop guard.*write/);
    // The scripted 5th turn was never consumed — the run ended at the guard.
    expect(
      service.getMessages().some((message) => "content" in message && JSON.stringify(message.content).includes("final answer")),
    ).toBe(false);
    // The guard message is persisted with the session and survives reload.
    const entries = parseSessionEntries(await adapter.read(service.getSessionInfo()?.path ?? ""));
    const assistantMessages = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message)
      .filter((message) => message.role === "assistant")
      .map((message) => JSON.stringify(message.content));
    expect(assistantMessages).toHaveLength(5); // 4 scripted tool turns + loop-guard message
    expect(assistantMessages[4]).toMatch(/Loop guard/);
  });

  it("yolo mode auto-approves mutating tools, but an explicit per-tool deny still wins", async () => {
    const scripted = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "note.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Understood, write is off-limits." }], stopReason: "stop" },
    ]);
    const sentTools: string[][] = [];
    const streamFn = ((model, context, options) => {
      sentTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return scripted(model, context, options);
    }) as StreamFn;
    // YOLO forces mutating→allow, but the per-tool deny on `write` must override it:
    // the tool is not sent (#541), and a stray call never runs or prompts.
    const { service, settings, setMode } = makeService(streamFn, async () => ({ approved: true, remember: false }));
    setMode("yolo");
    settings.approval = { mutating: "allow", perTool: { write: "deny" } };
    await service.sendPrompt("Create note.md");

    expect(sentTools[0]).not.toContain("write");
    expect(sentTools[0]).toContain("edit");
    const toolResult = service.getMessages().find((message) => message.role === "toolResult") as
      | { role: "toolResult"; isError: boolean }
      | undefined;
    expect(toolResult?.isError).toBe(true);
    expect(service.getMessages().filter((message) => message.role === "assistant")).toHaveLength(2);
  });

  it("safe mode asks before a mutating tool call", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "Other/x.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Ok, leaving it." }], stopReason: "stop" },
    ]);
    let confirmCalls = 0;
    const { service, settings, setMode } = makeService(streamFn, async () => {
      confirmCalls += 1;
      return { approved: false, remember: false };
    });
    setMode("safe");
    settings.approval = { mutating: "ask", perTool: {} };
    await service.sendPrompt("write a note");
    expect(confirmCalls).toBe(1);
  });

  it("safe mode runs read-only tools without approval", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "Other/x.md" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Ok." }], stopReason: "stop" },
    ]);
    let confirmCalls = 0;
    const { service, setMode } = makeService(streamFn, async () => {
      confirmCalls += 1;
      return { approved: false, remember: false };
    });
    setMode("safe");
    await service.sendPrompt("read a note");
    expect(confirmCalls).toBe(0);
  });

  it("dispatches a subagent, folds child usage into the session, and exposes subagents", async () => {
    const streamFn = scriptedStreamFn([
      // Parent turn 1: ask to dispatch the explorer subagent (S8 single role).
      { content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: { agent: "explorer", task: "summarize the inbox" } }], stopReason: "toolUse" },
      // Child turn: the explorer's reply (same injected stream serves the child).
      { content: [{ type: "text", text: "Inbox has 3 open threads." }], stopReason: "stop" },
      // Parent turn 2: the dispatch returned at once (U5 #1). The child finished
      // first, so its report was steered into this same turn.
      { content: [{ type: "text", text: "All done." }], stopReason: "stop" },
    ]);
    const { service } = makeService(streamFn);
    await service.sendPrompt("Use a subagent to check my inbox");
    await vi.waitFor(() => expect(service.getMessages().some((message) => message.role === "user" && JSON.stringify(message.content).includes("<subagent_report"))).toBe(true));
    await vi.waitFor(() => expect(service.isStreaming()).toBe(false));

    expect(service.getSubagents().map((subagent) => subagent.name)).toContain("explorer");
    const toolResult = service.getMessages().find((message) => message.role === "toolResult") as
      | { role: "toolResult"; isError: boolean; content: Array<{ type: string; text?: string }> }
      | undefined;
    expect(toolResult?.isError).toBe(false);
    const resultText = (toolResult?.content ?? []).map((block) => block.text ?? "").join("");
    expect(resultText).toContain('Started subagent "explorer" as sa-1');
    const report = service.getMessages().find((message) => message.role === "user" && JSON.stringify(message.content).includes("<subagent_report"));
    expect(JSON.stringify(report?.content)).toContain("Inbox has 3 open threads.");
    // Two parent model calls (2 each) plus the child's usage, counted from its report (2).
    expect(service.getSessionUsage().totalTokens).toBe(6);
  });

  it("exposes the deep-research skill only when web access is enabled", async () => {
    const off = makeService(cannedStreamFn("hi"));
    await off.service.initialize();
    expect(off.service.getSkills().map((skill) => skill.name)).not.toContain("deep-research");

    const on = makeService(cannedStreamFn("hi"));
    on.settings.web = { ...on.settings.web, enabled: true };
    await on.service.initialize();
    expect(on.service.getSkills().map((skill) => skill.name)).toContain("deep-research");
  });

  it("lists available subagents (and hints a skill) for an unknown /agent name", async () => {
    const { service, settings } = makeService(cannedStreamFn("unused"));
    settings.web = { ...settings.web, enabled: true }; // load the deep-research skill
    await service.initialize();

    await service.invokeAgent("deep", "do some research");
    const error = service.getError() ?? "";
    expect(error).toContain('No subagent named "deep"');
    expect(error).toContain("explorer"); // available built-in roles are listed (S8)
    expect(error).toMatch(/deep-research/); // "deep" is hinted as the deep-research skill
  });

  it("refuses /agent when the approval settings deny the subagent tool, without a model call (#541)", async () => {
    let calls = 0;
    const canned = cannedStreamFn("unused");
    const { service, settings } = makeService(((...args: Parameters<StreamFn>) => {
      calls += 1;
      return canned(...args);
    }) as StreamFn);
    settings.approval = { ...settings.approval, perTool: { subagent: "deny" } };
    await service.initialize();

    await service.invokeAgent("explorer", "summarize the inbox");
    expect(service.getError()).toMatch(/Subagents are denied by your approval settings/);
    expect(calls).toBe(0);
  });

  it("runs a resolved command plan as a prompt and surfaces an unresolved one as an error", async () => {
    const { service } = makeService(cannedStreamFn("noted"));
    await service.initialize();

    await service.invokeSkill("missing");
    expect(service.getError()).toBe('No skill named "missing".');
    expect(service.getMessages()).toEqual([]);

    await service.invokeInstruction("Prefer concise updates.");
    expect(service.getError()).toBeUndefined();
    const prompt = service.getMessages().find((message) => message.role === "user");
    expect(JSON.stringify(prompt)).toContain("Prefer concise updates.");
  });

  it("auto-compacts old turns once the context window fills, preserving usage", async () => {
    // The synthesized model has a 128k window. Large prompt bodies push the real
    // transcript estimate over the 80% threshold, while provider usage remains
    // separate so the test still proves dropped usage is preserved.
    const firstPrompt = `first ${"word ".repeat(50_000)}`;
    const secondPrompt = `second ${"word ".repeat(50_000)}`;
    const bigUsageStream: StreamFn = ((model: Model<"openai-completions">) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 110_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 110_100,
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

    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      openrouterApiKey: "test-key",
      // An id absent from pi's catalog → synthesized model with the default 128k window.
      openrouterModel: "test/compaction-model",
    };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    let summarizeCalls = 0;
    const service = new AgentService({
      app: { vault: { on: () => ({}), offref: () => {} }, workspace: {} } as unknown as App,
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: bigUsageStream,
      summarize: async () => {
        summarizeCalls += 1;
        return "Summary of earlier turns.";
      },
    });

    await service.sendPrompt(firstPrompt);
    await service.sendPrompt(secondPrompt);
    expect(service.getCompactionCount()).toBe(0); // only one user turn behind us so far

    await service.sendPrompt("third"); // maybeCompact runs before this prompt
    expect(summarizeCalls).toBe(1);
    expect(service.getCompactionCount()).toBe(1);

    const messages = service.getMessages();
    expect(isSummaryMessage(messages[0])).toBe(true);
    // The first turn was folded into the summary, not left verbatim.
    expect(messages.some((m) => JSON.stringify(m).includes('"first"'))).toBe(false);
    // 3 turns × 110_100 totalTokens, with the dropped turn folded into the session total.
    expect(service.getSessionUsage().totalTokens).toBe(330_300);

    // The compacted usage is carried on the summary message, so reloading the
    // session from disk into a fresh service preserves the total and the count.
    const path = service.getSessionInfo()?.path as string;
    const reloaded = new AgentService({
      app: { vault: { on: () => ({}), offref: () => {} }, workspace: {} } as unknown as App,
      getSettings: () => settings,
      sessionManager: new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry()),
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: bigUsageStream,
      summarize: async () => "unused",
    });
    await reloaded.loadSession(path);
    expect(reloaded.getCompactionCount()).toBe(1);
    expect(reloaded.getSessionUsage().totalTokens).toBe(330_300);
  });

  it("reloads the persisted transcript when compaction cannot replace the live agent", async () => {
    const firstPrompt = `first ${"word ".repeat(50_000)}`;
    const secondPrompt = `second ${"word ".repeat(50_000)}`;
    let streamCalls = 0;
    const bigUsageStream: StreamFn = ((model: Model<"openai-completions">) => {
      streamCalls += 1;
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 110_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 110_100,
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

    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      openrouterApiKey: "test-key",
      openrouterModel: "test/compaction-model",
    };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    let summarizeCalls = 0;
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: bigUsageStream,
      summarize: async () => {
        summarizeCalls += 1;
        return "Summary written before the replace failed.";
      },
    });

    await service.sendPrompt(firstPrompt);
    await service.sendPrompt(secondPrompt);
    expect(streamCalls).toBe(2);

    // Simulate the agent replacement failing after the JSONL rewrite succeeds.
    const conversation = (service as unknown as {
      conversation: { installTranscript: (messages: AgentMessage[]) => unknown };
    }).conversation;
    const install = conversation.installTranscript.bind(conversation);
    let failedOnce = false;
    conversation.installTranscript = (messages) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error("simulated replace failure");
      }
      return install(messages);
    };

    await service.sendPrompt("third");
    expect(failedOnce).toBe(true);
    expect(streamCalls).toBe(3);
    expect(summarizeCalls).toBe(1);
    expect(service.getMessages()[0] && isSummaryMessage(service.getMessages()[0])).toBe(true);

    // The next turn must continue from the persisted, compacted session rather
    // than the stale in-memory transcript or a second summary.
    await service.sendPrompt("fourth");
    expect(streamCalls).toBe(4);
    expect(service.getCompactionCount()).toBe(1);
    expect(service.getMessages().some((message) => JSON.stringify(message).includes("first"))).toBe(false);
    const path = service.getSessionInfo()?.path as string;
    const persisted = parseSessionEntries(await adapter.read(path));
    expect(persisted.filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(persisted.filter((entry) => entry.type === "message" && isSummaryMessage(entry.message))).toHaveLength(0);
  });

  it("records skipped manual compaction attempts in the session audit log", async () => {
    const { service, adapter } = makeService(cannedStreamFn("unused"));

    const result = await service.compactNow("preserve decisions");

    expect(result.compacted).toBe(false);
    const events = await persistedActionAuditEvents(adapter, service);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "compaction",
          action: "start",
          trigger: "manual",
          hasInstructions: true,
        }),
        expect.objectContaining({
          category: "compaction",
          action: "end",
          trigger: "manual",
          status: "skipped",
          reason: "no_plan",
          message: expect.stringContaining("Need at least two user turns"),
        }),
      ]),
    );
  });

  it("records successful manual compaction with one start and one end event", async () => {
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: cannedStreamFn("ok"),
      summarize: async () => "Manual summary.",
    });

    await service.sendPrompt("first request ".repeat(100));
    await service.sendPrompt("second request ".repeat(100));
    const result = await service.compactNow();

    expect(result.compacted).toBe(true);
    const events = await persistedActionAuditEvents(adapter, service);
    const compactionEvents = events.filter((event) => event.category === "compaction");
    expect(compactionEvents.filter((event) => event.action === "start")).toHaveLength(1);
    expect(compactionEvents.filter((event) => event.action === "end")).toHaveLength(1);
    expect(compactionEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "compaction",
          action: "end",
          trigger: "manual",
          status: "compacted",
        }),
      ]),
    );
  });

  it("reports busy when a manual compaction races another pass", async () => {
    let started!: () => void;
    let release!: () => void;
    let secondEntered!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const secondEnteredPromise = new Promise<void>((resolve) => {
      secondEntered = resolve;
    });
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: cannedStreamFn("ok"),
      summarize: async () => {
        started();
        await gate;
        return "Manual summary.";
      },
    });

    await service.sendPrompt("first request ".repeat(100));
    await service.sendPrompt("second request ".repeat(100));

    // Hold the runtime pass directly so compactNow reaches the busy guard with
    // a deterministic in-flight run. Track the second runtime entry: the manual
    // path awaits its audit write first, so releasing before that entry lets the
    // first pass finish and hides the race.
    const compaction = (service as unknown as { compaction: AgentCompactionRuntime }).compaction;
    const originalCompact = compaction.compactWithResult.bind(compaction);
    let runtimeCalls = 0;
    compaction.compactWithResult = async (messages, contextWindow, options) => {
      runtimeCalls += 1;
      if (runtimeCalls === 2) secondEntered();
      return originalCompact(messages, contextWindow, options);
    };

    const first = compaction.compactWithResult(service.getMessages(), 1_000, { force: true });
    await startedPromise;
    const secondPromise = service.compactNow("keep the budget");
    await secondEnteredPromise;
    // Release after the manual call is inside the runtime. On the parent it
    // joins the first pass; on the fix it has already returned busy.
    release();
    const second = await secondPromise;

    expect(second).toMatchObject({
      compacted: false,
      message: expect.stringContaining("already running"),
    });
    await expect(first).resolves.toMatchObject({ status: "compacted" });
  });

  it("blocks a prompt when the session changes during turn preparation", async () => {
    let streamCalls = 0;
    const bigUsageStream: StreamFn = ((model: Model<"openai-completions">) => {
      streamCalls += 1;
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 110_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 110_100,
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

    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      openrouterApiKey: "test-key",
      openrouterModel: "test/compaction-model",
    };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: bigUsageStream,
      summarize: async () => {
        started();
        await gate;
        return "Late summary.";
      },
    });

    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    expect(streamCalls).toBe(2);

    const run = service.sendPrompt("third that must not run");
    await startedPromise;
    await service.newSession();
    release();
    await run;

    expect(streamCalls).toBe(2);
    expect(service.getError()).toMatch(/session changed while preparing this turn/i);
  });

  it("keeps the recovery error and skips the prompt when the live replace fails", async () => {
    let streamCalls = 0;
    const bigUsageStream: StreamFn = ((model: Model<"openai-completions">) => {
      streamCalls += 1;
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 110_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 110_100,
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

    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      openrouterApiKey: "test-key",
      openrouterModel: "test/compaction-model",
    };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: bigUsageStream,
      summarize: async () => "Summary that cannot be installed.",
    });

    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    expect(streamCalls).toBe(2);

    const conversation = (service as unknown as {
      conversation: { installTranscript: (messages: AgentMessage[]) => unknown };
    }).conversation;
    conversation.installTranscript = () => {
      throw new Error("simulated replace failure");
    };
    const originalLoad = sessionManager.loadSession.bind(sessionManager);
    sessionManager.loadSession = async () => {
      throw new Error("simulated recovery load failure");
    };

    await service.sendPrompt("third");

    expect(streamCalls).toBe(2);
    expect(service.getError()).toMatch(/Compaction rewrote the saved session/);
    sessionManager.loadSession = originalLoad;
  });

  it("returns a normal result when the session changes during manual compaction", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: cannedStreamFn("ok"),
      summarize: async () => {
        started();
        await gate;
        return "Late manual summary.";
      },
    });

    await service.sendPrompt("first request ".repeat(100));
    await service.sendPrompt("second request ".repeat(100));
    const firstPath = service.getSessionInfo()?.path as string;
    await service.newSession();
    const secondPath = service.getSessionInfo()?.path as string;
    await service.loadSession(firstPath);
    const secondBefore = await adapter.read(secondPath);

    const compaction = service.compactNow();
    await startedPromise;
    await service.loadSession(secondPath);
    release();

    await expect(compaction).resolves.toMatchObject({
      compacted: false,
      message: expect.stringMatching(/session changed/i),
    });
    expect(await adapter.read(secondPath)).toBe(secondBefore);
  });

  it("does not write A into B when the session changes during the manual compaction audit", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: cannedStreamFn("ok"),
      summarize: async () => "Late manual summary.",
    });

    await service.sendPrompt("first request ".repeat(100));
    await service.sendPrompt("second request ".repeat(100));
    const firstPath = service.getSessionInfo()?.path as string;
    await service.newSession();
    const secondPath = service.getSessionInfo()?.path as string;
    await service.loadSession(firstPath);
    const secondBefore = parseSessionEntries(await adapter.read(secondPath)).filter(
      (entry) => entry.type === "message",
    );

    const originalAppend = sessionManager.appendActionAuditEvent.bind(sessionManager);
    let gated = false;
    sessionManager.appendActionAuditEvent = async (event) => {
      if (!gated && event.category === "compaction" && event.action === "start") {
        gated = true;
        started();
        await gate;
      }
      return originalAppend(event);
    };

    const compaction = service.compactNow();
    await startedPromise;
    await service.loadSession(secondPath);
    release();

    await expect(compaction).resolves.toMatchObject({
      compacted: false,
      message: expect.stringMatching(/session changed/i),
    });
    expect(await adapter.read(secondPath)).not.toContain("Late manual summary");
    expect(
      parseSessionEntries(await adapter.read(secondPath)).filter((entry) => entry.type === "message"),
    ).toEqual(secondBefore);
    sessionManager.appendActionAuditEvent = originalAppend;
  });

  it("does not let manual compaction overwrite a transcript truncation", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const adapter = new MemoryAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: minimalApp(),
      getSettings: () => settings,
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
      streamFn: cannedStreamFn("ok"),
      summarize: async () => {
        started();
        await gate;
        return "Summary that must not replace the truncation.";
      },
    });

    await service.sendPrompt("first request ".repeat(100));
    await service.sendPrompt("second request ".repeat(100));
    const sessionPath = service.getSessionInfo()?.path as string;

    const compaction = service.compactNow();
    await startedPromise;
    await service.truncateMessages(1);
    release();

    await expect(compaction).resolves.toMatchObject({
      compacted: false,
      message: expect.stringMatching(/session changed/i),
    });
    const entries = parseSessionEntries(await adapter.read(sessionPath));
    const persisted = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
    expect(persisted).toHaveLength(1);
    expect(isSummaryMessage(persisted[0])).toBe(false);
  });

  it("refuses steering prepared for a different session token", async () => {
    const controlled = controlledStreamFn(["answer"]);
    const { service } = makeService(controlled.streamFn);

    await service.initialize();
    const sessionToken = service.getSessionToken();
    await service.newSession();
    await service.steerPrompt("stale steering", undefined, sessionToken);

    expect(service.getError()).toMatch(/session changed while preparing this turn/i);
    expect(controlled.runs).toHaveLength(0);
    expect(userTexts(service.getMessages())).toEqual([]);
  });

  it("queues steering into an active run and persists transcript order", async () => {
    const controlled = controlledStreamFn(["first answer", "steered answer"]);
    const { service, adapter } = makeService(controlled.streamFn);

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");

    await service.steerPrompt("keep citations strict");
    controlled.runs[0].finish();
    await waitFor(() => controlled.runs.length === 2, "steered continuation");

    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "keep citations strict"]);
    controlled.runs[1].finish();
    await run;

    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(userTexts(service.getMessages())).toEqual(["initial request", "keep citations strict"]);
    await expect(persistedMessageRoles(adapter, service)).resolves.toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("detaches a streaming agent before creating the next session file", async () => {
    const controlled = controlledStreamFn(["old answer"]);
    const { service, adapter, sessionManager } = makeService(controlled.streamFn);

    const run = service.sendPrompt("old request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "old active stream");

    const originalCreate = sessionManager.createSession.bind(sessionManager);
    let streamingAtCreate: boolean | undefined;
    sessionManager.createSession = async (defaults) => {
      streamingAtCreate = service.isStreaming();
      return originalCreate(defaults);
    };

    const swap = service.newSession();
    await waitFor(() => streamingAtCreate !== undefined, "new session create");
    expect(streamingAtCreate).toBe(false);

    controlled.runs[0].finish();
    await Promise.all([run, swap]);

    const newPath = service.getSessionInfo()?.path as string;
    const persisted = await adapter.read(newPath);
    expect(persisted).not.toContain("old request");
    expect(persisted).not.toContain("old answer");
  });

  it("waits for an in-flight session swap before sending", async () => {
    const controlled = controlledStreamFn(["first answer", "during swap answer"]);
    const { service, adapter, sessionManager } = makeService(controlled.streamFn);

    const first = service.sendPrompt("first request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    controlled.runs[0].finish();
    await first;
    const firstPath = service.getSessionInfo()?.path as string;

    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.newSession();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.newSession();
    const currentPath = service.getSessionInfo()?.path as string;
    expect(currentPath).not.toBe(firstPath);
    // Make the current session unambiguously the most recent so a send that
    // bypasses the swap queue cannot accidentally land in the target session.
    const currentEntries = parseSessionEntries(await adapter.read(currentPath));
    const future = Date.now() + 60_000;
    for (const entry of currentEntries) {
      if (entry.type === "message") entry.message.timestamp = future;
      else if ("timestamp" in entry) entry.timestamp = new Date(future).toISOString();
    }
    await adapter.write(currentPath, serializeSessionEntries(currentEntries));

    const originalLoad = sessionManager.loadSession.bind(sessionManager);
    let releaseLoad!: () => void;
    let markStarted!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const loadStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    sessionManager.loadSession = async (path: string) => {
      markStarted();
      await loadGate;
      return originalLoad(path);
    };

    const swap = service.loadSession(firstPath);
    await loadStarted;
    const send = service.sendPrompt("during swap");
    releaseLoad();
    await swap;
    await waitFor(() => controlled.runs.length === 2, "prompt after swap");
    controlled.runs[1].finish();
    await send;

    expect(service.getSessionInfo()?.path).toBe(firstPath);
    expect(userTexts(service.getMessages())).toEqual(["first request", "during swap"]);
    await expect(adapter.read(firstPath)).resolves.toContain("during swap");
    await expect(adapter.read(currentPath)).resolves.not.toContain("during swap");
  });

  it("clears queued steering when the user stops the active run", async () => {
    const controlled = controlledStreamFn(["will abort", "fresh answer"]);
    const { service } = makeService(controlled.streamFn);

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");

    await service.steerPrompt("do not run this after stop");
    service.abort();
    await run;

    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(userTexts(service.getMessages())).toEqual(["initial request"]);

    const next = service.sendPrompt("fresh request");
    await waitFor(() => controlled.runs.length === 2, "fresh run");
    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "fresh request"]);
    controlled.runs[1].finish();
    await next;
  });

  it("returns steering stranded by a guard end and keeps it out of the next prompt", async () => {
    const controlled = controlledStreamFn(["guarded answer", "fresh answer"]);
    const { service } = makeService(controlled.streamFn);
    const loopGuard = (service as unknown as { loopGuard: { finishTurn: () => unknown } }).loopGuard;
    const capSpy = vi.spyOn(loopGuard, "finishTurn").mockReturnValue({ action: "end" });

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    await service.steerPrompt("stranded steer");
    controlled.runs[0].finish();
    await run;
    capSpy.mockRestore();

    expect(userTexts(service.getMessages())).toEqual(["initial request"]);
    const next = service.sendPrompt("fresh request");
    await waitFor(() => controlled.runs.length === 2, "fresh run");
    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "fresh request"]);
    controlled.runs[1].finish();
    await next;
    expect(userTexts(service.getMessages())).toEqual(["initial request", "fresh request"]);

    expect(service.takeUndeliveredSteers()).toEqual(["stranded steer"]);
    expect(service.takeUndeliveredSteers()).toEqual([]);
  });

  /** Hold the next turn in its pre-stream window (in flight, not streaming) until `release` runs. */
  function holdTurnStart(service: unknown): { release: (error?: string) => void } {
    const options = (service as { promptTurns: { options: { maybeCompact: () => Promise<string | undefined> } } }).promptTurns.options;
    const original = options.maybeCompact;
    let release: (error?: string) => void = () => {};
    options.maybeCompact = () =>
      new Promise<string | undefined>((resolve) => {
        release = (error) => {
          options.maybeCompact = original;
          resolve(error);
        };
      });
    return { release: (error) => release(error) };
  }

  it("delivers a steer sent while a turn is starting, not yet streaming (B1, swallowed mobile message)", async () => {
    const controlled = controlledStreamFn(["first answer", "answer to the steer"]);
    const { service } = makeService(controlled.streamFn);
    const gate = holdTurnStart(service);

    const run = service.sendPrompt("initial request");
    await waitFor(() => service.isTurnInFlight() && !service.isStreaming(), "turn starting");
    await service.steerPrompt("held steer");
    gate.release();
    await waitFor(() => controlled.runs.length === 1, "first run");
    controlled.runs[0].finish();
    await waitFor(() => controlled.runs.length === 2, "steer run");
    controlled.runs[1].finish();
    await run;

    expect(userTexts(service.getMessages())).toEqual(["initial request", "held steer"]);
    expect(service.takeUndeliveredSteers()).toEqual([]);
  });

  it("returns a held steer to the composer when the starting turn never runs", async () => {
    const controlled = controlledStreamFn(["never streamed"]);
    const { service } = makeService(controlled.streamFn);
    const gate = holdTurnStart(service);

    const run = service.sendPrompt("initial request");
    await waitFor(() => service.isTurnInFlight() && !service.isStreaming(), "turn starting");
    await service.steerPrompt("held steer");
    gate.release("compaction failed");
    await run;

    expect(controlled.runs.length).toBe(0);
    expect(service.takeUndeliveredSteers()).toEqual(["held steer"]);
  });

  it("returns queued steering text when the user stops the active run", async () => {
    const controlled = controlledStreamFn(["will abort"]);
    const { service } = makeService(controlled.streamFn);

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    await service.steerPrompt("keep this draft");
    service.abort();
    await run;

    expect(userTexts(service.getMessages())).toEqual(["initial request"]);
    expect(service.takeUndeliveredSteers()).toEqual(["keep this draft"]);
  });

  it("stops only the active tab when two services share settings", async () => {
    const first = controlledStreamFn(["first answer"]);
    const second = controlledStreamFn(["second answer"]);
    const a = makeService(first.streamFn);
    const b = makeService(second.streamFn);

    const runA = a.service.sendPrompt("a request");
    const runB = b.service.sendPrompt("b request");
    await waitFor(() => first.runs.length === 1 && second.runs.length === 1, "both active streams");

    a.service.abort();
    await runA;
    expect(b.service.isStreaming()).toBe(true);

    second.runs[0].finish();
    await runB;
    expect(userTexts(b.service.getMessages())).toEqual(["b request"]);
    expect(b.service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(userTexts(a.service.getMessages())).toEqual(["a request"]);
  });

  it("clears queued steering when the spend cap stops a run", async () => {
    const controlled = controlledStreamFn(["first answer", "must not run"], 0.02);
    const { service, settings } = makeService(controlled.streamFn);
    settings.notifications.costCapUsd = 0.01;

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    await service.steerPrompt("stale steering");

    controlled.runs[0].finish();
    await run;
    await waitFor(() => !service.isStreaming(), "spend-capped run to settle");
    expect(service.getError()).toMatch(/stopped this turn/i);

    // Raise the cap and send again. Any queued stop-time messages would be
    // drained into this run's context; a stop must leave the queue empty.
    settings.notifications.costCapUsd = 1;
    const next = service.sendPrompt("fresh request");
    await waitFor(() => controlled.runs.length === 2, "fresh run");
    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "fresh request"]);
    controlled.runs[1].finish();
    await next;
  });

  it("blocks new turns once the spend cap per conversation is reached", async () => {
    const costStream: StreamFn = ((model: Model<"openai-completions">) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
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

    const { service, settings } = makeService(costStream);
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("one"); // allowed: cost is 0 at send time
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(0.02, 6);

    await service.sendPrompt("two"); // blocked: 0.02 already ≥ 0.01 cap
    expect(service.getError()).toMatch(/spend cap/i);
    // The blocked prompt never ran, so only the first turn's two messages exist.
    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("counts spend across conversations and blocks every tab at the all-conversations cap", async () => {
    const reply = () => scriptedCostStreamFn([{ content: [{ type: "text", text: "ok" }], stopReason: "stop", costTotal: 0.02 }]);
    const tabA = makeService(reply());
    const tabB = makeService(reply());
    // Two tabs of one plugin share one settings object and one ledger.
    const shared = tabA.settings;
    shared.notifications = { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0.03 };
    shared.spendLedger = { days: {} };
    tabB.settings.notifications = shared.notifications;
    tabB.settings.spendLedger = shared.spendLedger;

    await tabA.service.sendPrompt("one"); // 0.02 spent: under the cap
    await tabB.service.sendPrompt("two"); // allowed: 0.02 < 0.03 at send time; 0.04 spent after it
    expect(Object.values(shared.spendLedger.days).reduce((sum, usd) => sum + usd, 0)).toBeCloseTo(0.04, 6);

    await tabA.service.sendPrompt("three"); // blocked by the total, though this conversation spent only 0.02
    expect(tabA.service.getError()).toMatch(/across all conversations/i);
    expect(tabA.service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("says so in the console when the spend ledger cannot be saved (the total would reset after a restart)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const tab = makeService(
      scriptedCostStreamFn([{ content: [{ type: "text", text: "ok" }], stopReason: "stop", costTotal: 0.02 }]),
      undefined,
      undefined,
      undefined,
      undefined,
      async () => { throw new Error("disk full"); },
    );
    tab.settings.spendLedger = { days: {} };
    await tab.service.sendPrompt("one");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn.mock.calls.flat().join(" ")).toContain("could not save the spend ledger");
    warn.mockRestore();
  });

  it("keeps counting spend after a conversation is deleted", async () => {
    const tab = makeService(scriptedCostStreamFn([{ content: [{ type: "text", text: "ok" }], stopReason: "stop", costTotal: 0.02 }]));
    tab.settings.spendLedger = { days: {} };
    tab.settings.notifications = { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0.01 };
    await tab.service.sendPrompt("one");
    await tab.service.newSession(); // the old conversation's messages are gone from this tab
    expect(tab.service.getSessionUsage().cost?.total ?? 0).toBe(0);
    await tab.service.sendPrompt("two");
    expect(tab.service.getError()).toMatch(/across all conversations/i);
  });

  it("aborts an in-flight turn once the running turn crosses the spend cap", async () => {
    // Turn 1 is a tool call that already costs 0.02 (> the 0.01 cap); the loop
    // must abort after that turn instead of proceeding to a second turn.
    const stream = scriptedCostStreamFn([
      { content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "n.md", content: "x" } }], stopReason: "toolUse", costTotal: 0.02 },
      { content: [{ type: "text", text: "should not run" }], stopReason: "stop", costTotal: 0.02 },
    ]);
    const { service, settings } = makeService(stream, async () => ({ approved: true, remember: false }));
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("go"); // cost is 0 at send time, so the turn starts
    // The "stopped this turn" wording is only produced by the in-flight
    // enforceSpendCap path (the pre-send block uses different wording), so this
    // proves the cap fired mid-run and aborted the agent.
    expect(service.getError()).toMatch(/stopped this turn/i);
  });

  it("a cap reached after a reply with tool calls lets every tool finish, then stops before the next model call", async () => {
    const calls = ["c1", "c2", "c3"].map((id) => ({ type: "toolCall" as const, id, name: "current_time", arguments: {} }));
    const stream = scriptedCostStreamFn([
      { content: calls, stopReason: "toolUse", costTotal: 0.02 },
      { content: [{ type: "text", text: "must not run" }], stopReason: "stop", costTotal: 0.02 },
    ]);
    const { service, settings } = makeService(stream, async () => ({ approved: true, remember: false }));
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("go");

    const messages = service.getMessages();
    // Tools cost no model tokens: all three ran and every call has a result (none cut, none "Operation aborted").
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => (message as { toolCallId: string }).toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(results.some((message) => (message as { isError?: boolean }).isError)).toBe(false);
    // The next model request was not made, and the cap message is the one error.
    expect(JSON.stringify(messages)).not.toContain("must not run");
    expect(service.getError()).toMatch(/Spend cap of \$0\.01 reached/);
    // The cut request leaves no raw abort text behind (no `throwIfAborted`, nothing for a Retry button).
    expect(messages.some((message) => Boolean((message as { errorMessage?: string }).errorMessage))).toBe(false);
  });

  it("the all-conversations cap also lets every started tool finish, then stops before the next model call", async () => {
    const calls = ["c1", "c2", "c3"].map((id) => ({ type: "toolCall" as const, id, name: "current_time", arguments: {} }));
    const stream = scriptedCostStreamFn([
      { content: calls, stopReason: "toolUse", costTotal: 0.02 },
      { content: [{ type: "text", text: "must not run" }], stopReason: "stop", costTotal: 0.02 },
    ]);
    const { service, settings } = makeService(stream, async () => ({ approved: true, remember: false }));
    settings.spendLedger = { days: {} };
    settings.notifications = { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0.01 };

    await service.sendPrompt("go");

    const messages = service.getMessages();
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => (message as { toolCallId: string }).toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(results.some((message) => (message as { isError?: boolean }).isError)).toBe(false);
    expect(JSON.stringify(messages)).not.toContain("must not run");
    expect(service.getError()).toMatch(/across all conversations/i);
    expect(messages.some((message) => Boolean((message as { errorMessage?: string }).errorMessage))).toBe(false);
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
