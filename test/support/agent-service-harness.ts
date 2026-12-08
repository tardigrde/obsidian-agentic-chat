import { TFile, TFolder, type App } from "obsidian";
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
