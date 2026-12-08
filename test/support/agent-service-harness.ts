import { TFile, TFolder, type App } from "obsidian";
import * as obsidianMock from "obsidian";
import { afterEach } from "vitest";
import { type AssistantMessage, type Model, type TranscriptContext, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import { AgentService } from "../../src/agent/agent-service";
import { type UserApprovalChoice } from "../../src/agent/tool-call-controller";
import { type AskUserHandler } from "../../src/tools/ask-user-tool";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { type AgentMode } from "../../src/agent/modes";
import { type WebFetcher } from "../../src/tools/web-fetch";
import { parseSessionEntries } from "../../src/session/jsonl";
import { FakeAdapter as MemoryAdapter } from "./fake-adapter";
import { FakeVault } from "../helpers/fake-vault";
import { FakeGateway, installGateway, type GatewayTurn, type RequestUrlHook, type Usage } from "./fake-gateway";
import { GATEWAY_SETTINGS } from "../helpers/wire-turn";
import { configureCapabilityProbe, refreshCapabilities, resetCapabilityStoreForTests } from "../../src/llm/capability-store";
import { normalizeOpenAICompatibleApiBaseUrl } from "../../src/llm/models";
import { createObsidianFetcher } from "../../src/tools/web-fetch";

/** Stream function that returns a fixed assistant reply without any network. */
export function cannedStreamFn(text: string): StreamFn {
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
export function scriptedStreamFn(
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
export function scriptedCostStreamFn(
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

export interface ControlledStreamRun {
  context: TranscriptContext;
  finish: () => void;
}

export function controlledStreamFn(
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

export function assistantMessage(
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

export async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function userTexts(messages: readonly AgentMessage[]): string[] {
  return messages
    .filter((message): message is Extract<AgentMessage, { role: "user" }> => message.role === "user")
    .map((message) => contentText(message.content));
}

export function contentText(content: Extract<AgentMessage, { role: "user" }>["content"]): string {
  if (typeof content === "string") return content;
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

export async function persistedMessageRoles(adapter: MemoryAdapter, service: AgentService): Promise<string[]> {
  const path = service.getSessionInfo()?.path;
  if (!path) throw new Error("No active session path.");
  const entries = parseSessionEntries(await adapter.read(path));
  return entries.filter((entry) => entry.type === "message").map((entry) => entry.message.role);
}

export async function persistedActionAuditEvents(adapter: MemoryAdapter, service: AgentService) {
  const path = service.getSessionInfo()?.path;
  if (!path) throw new Error("No active session path.");
  return parseSessionEntries(await adapter.read(path))
    .filter((entry) => entry.type === "action_audit")
    .map((entry) => entry.event);
}

export function makeService(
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

export function minimalApp(): App {
  return { vault: { on: () => ({}), offref: () => {}, getAbstractFileByPath: () => null, getAllLoadedFiles: () => [] }, workspace: {} } as unknown as App;
}

export function vaultBackedApp(): { app: App; vault: FakeVault } {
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

/** The price the fake gateway lists for `fake-model`, in USD per token (the `/models` row below). */
export const GATEWAY_PRICE = { prompt: 0.00001, completion: 0.00002 } as const;
export const PRICED_MODELS = [{ id: "fake-model", pricing: { prompt: String(GATEWAY_PRICE.prompt), completion: String(GATEWAY_PRICE.completion) } }];

/** The USD a turn with this usage costs at the gateway's listed price: a test asserts it, not a typed dollar value. */
export function costOf(usage: Usage): number {
  return usage.prompt_tokens * GATEWAY_PRICE.prompt + usage.completion_tokens * GATEWAY_PRICE.completion;
}

export interface GatewayServiceOptions {
  turns: GatewayTurn[];
  /** `openai-compatible` answers one JSON body; `openrouter` takes the SSE path. */
  provider?: "openai-compatible" | "openrouter";
  /** Merged over the defaults (spend caps, approval). `settings.notifications` is merged one level down. */
  settings?: Partial<AgenticChatSettings>;
  mode?: AgentMode;
  confirmToolCall?: () => Promise<UserApprovalChoice>;
  askUser?: AskUserHandler;
  saveSettings?: () => Promise<void>;
  /** Reuse this gateway (a second tab of the same plugin): no new fake is installed. */
  sharedGateway?: FakeGateway;
  /** Reuse this session store (a reload of the same vault). */
  adapter?: MemoryAdapter;
  summarize?: ConstructorParameters<typeof AgentService>[0]["summarize"];
  app?: App;
}

const gatewayUndo: Array<() => void> = [];
afterEach(() => {
  while (gatewayUndo.length > 0) gatewayUndo.pop()?.();
  resetCapabilityStoreForTests();
});

/**
 * Wire seam: the real `AgentService` with no injected stream, talking to a
 * `FakeGateway` at HTTP level, so request shaping, retries, usage and cost run.
 * Use it for anything about requests, money or sessions after a turn. The fake is
 * removed after each test. Compare `makeService` (Loop seam: timing only).
 */
export async function makeGatewayService(options: GatewayServiceOptions): Promise<{
  service: AgentService;
  gateway: FakeGateway;
  adapter: MemoryAdapter;
  settings: AgenticChatSettings;
  sessionManager: ObsidianSessionManager;
  setMode: (mode: AgentMode) => void;
}> {
  const gateway = options.sharedGateway ?? new FakeGateway(options.turns, { models: PRICED_MODELS });
  if (!options.sharedGateway) gatewayUndo.push(installGateway(gateway, obsidianMock as unknown as RequestUrlHook));
  const provider = options.provider ?? "openai-compatible";
  const settings: AgenticChatSettings = {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    ...(provider === "openai-compatible" ? GATEWAY_SETTINGS : { provider: "openrouter" as const, openrouterModel: "fake-model" }),
    ...options.settings,
    approval: { ...DEFAULT_SETTINGS.approval, ...(options.settings?.approval ?? {}) },
    notifications: { ...DEFAULT_SETTINGS.notifications, ...(options.settings?.notifications ?? {}) },
  };
  if (provider === "openai-compatible") {
    // The price comes from the gateway's `/models` row, as in the real app: probe it before the first turn.
    configureCapabilityProbe({ fetcher: () => createObsidianFetcher(), apiKey: () => "test-key" });
    await refreshCapabilities("openai-compatible", normalizeOpenAICompatibleApiBaseUrl(settings.openaiCompatibleBaseUrl), settings.openaiCompatibleModel);
  }
  let mode: AgentMode = options.mode ?? "safe";
  const adapter = options.adapter ?? new MemoryAdapter();
  const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  const service = new AgentService({
    app: options.app ?? minimalApp(),
    getSettings: () => settings,
    getMode: () => mode,
    sessionManager,
    confirmToolCall: options.confirmToolCall ?? (async () => ({ approved: true, remember: false })),
    askUser: options.askUser,
    saveSettings: options.saveSettings,
    summarize: options.summarize,
  });
  return { service, gateway, adapter, settings, sessionManager, setMode: (next) => { mode = next; } };
}

/** The user texts a chat request carried, in order (what the model was sent). */
export function wireUserTexts(body: Record<string, unknown> | undefined): string[] {
  const messages = Array.isArray(body?.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
  return messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text: unknown }).text) : "")).join("\n")
          : "",
    );
}
