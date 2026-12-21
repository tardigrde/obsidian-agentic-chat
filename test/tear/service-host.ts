import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { AgentService } from "../../src/agent/agent-service";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import type { FakeAdapter } from "../support/fake-adapter";

/**
 * Shared host parts for the AgentService tear models: a model stream the test
 * finishes by hand (each answer bills 2 tokens), a real service over a fake
 * adapter, and the transcript as plain lines.
 */

export interface Line {
  role: string;
  text: string;
}

export interface Run {
  finish: () => void;
  settled: boolean;
}

export const ANSWER = "answer";

export function controlledFrom(runs: Run[]): StreamFn {
  return ((model: Model<"openai-completions">, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: ANSWER }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as const,
      timestamp: 1,
    };
    const run: Run = {
      settled: false,
      finish() {
        if (run.settled) return;
        run.settled = true;
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      },
    };
    runs.push(run);
    options?.signal?.addEventListener("abort", () => run.finish(), { once: true });
    return stream;
  }) as unknown as StreamFn;
}

export async function flush(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export async function untilInFlight(service: AgentService): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (service.isTurnInFlight()) return;
    await flush(1);
  }
}

export function makeService(adapter: FakeAdapter, runs: Run[], overrides: Partial<AgenticChatSettings> = {}): AgentService {
  const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key", ...overrides };
  return new AgentService({
    app: {
      vault: { on: () => ({}), offref: () => {}, getAbstractFileByPath: () => null, getAllLoadedFiles: () => [] },
      workspace: {},
    } as never,
    getSettings: () => settings,
    getMode: () => "safe",
    sessionManager: new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry()),
    confirmToolCall: async () => ({ approved: true, remember: false }),
    streamFn: controlledFrom(runs),
  });
}

export function lines(service: AgentService): Line[] {
  return service.getMessages().map((message) => {
    const content = (message as { content: unknown }).content;
    const text =
      typeof content === "string"
        ? content
        : (content as Array<{ type: string; text?: string }>)
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n");
    return { role: message.role, text };
  });
}
