import type { App } from "obsidian";
import * as obsidianMock from "obsidian";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { AgentService } from "../../src/agent/agent-service";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { FakeAdapter } from "../support/fake-adapter";
import { FakeGateway, installGateway, type GatewayOptions, type GatewayTurn, type RequestUrlHook } from "../support/fake-gateway";

/**
 * One user turn through the real `AgentService` with NO injected stream: the
 * production provider path (model build, request shaping, retries, SSE parse,
 * usage, cost) talks to a fake gateway at the wire. Compare
 * `runAgentReplay`, which replaces that whole path with scripted events.
 */
export interface WireTurnOptions {
  turns: GatewayTurn[];
  gateway?: GatewayOptions;
  prompt?: string;
  settings?: Partial<AgenticChatSettings>;
  app?: App;
  /** Runs while the turn is in flight (for example `service.abort()` against a hung gateway). */
  during?: (service: AgentService, gateway: FakeGateway) => Promise<void> | void;
}

export interface WireTurnResult {
  gateway: FakeGateway;
  service: AgentService;
  events: AgentEvent[];
  messages: AgentMessage[];
  /** The last assistant message, as the transcript shows it. */
  answer: { text: string; errorMessage?: string; stopReason?: string };
  usage: Usage;
  sessionText: string;
}

/** An OpenAI-compatible gateway on loopback, the shape most self-hosters use. */
export const GATEWAY_SETTINGS: Partial<AgenticChatSettings> = {
  provider: "openai-compatible",
  openaiCompatibleBaseUrl: "http://127.0.0.1:4010/v1",
  openaiCompatibleModel: "fake-model",
  openaiCompatibleApiKey: "test-key",
};

export async function runWireTurn(options: WireTurnOptions): Promise<WireTurnResult> {
  const settings: AgenticChatSettings = {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    ...GATEWAY_SETTINGS,
    ...options.settings,
    approval: { ...DEFAULT_SETTINGS.approval, ...(options.settings?.approval ?? {}) },
  };
  const gateway = new FakeGateway(options.turns, options.gateway);
  const uninstall = installGateway(gateway, obsidianMock as unknown as RequestUrlHook);
  try {
    const adapter = new FakeAdapter();
    const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const service = new AgentService({
      app: options.app ?? ({ vault: { on: () => ({}), offref: () => {} }, workspace: {} } as unknown as App),
      getSettings: () => settings,
      getMode: () => "safe",
      sessionManager,
      confirmToolCall: async () => ({ approved: true, remember: false }),
    });
    const events: AgentEvent[] = [];
    service.onEvent((event) => {
      events.push(event);
    });
    const turn = service.sendPrompt(options.prompt ?? "hello");
    await Promise.all([turn, options.during ? Promise.resolve(options.during(service, gateway)) : undefined]);
    const messages = service.getMessages();
    const last = [...messages].reverse().find((message) => message.role === "assistant") as
      | { content?: Array<{ type: string; text?: string }>; errorMessage?: string; stopReason?: string }
      | undefined;
    const sessionText = [...adapter.files.entries()]
      .filter(([path]) => path.endsWith(".jsonl"))
      .map(([, content]) => content)
      .join("\n");
    return {
      gateway,
      service,
      events,
      messages,
      answer: {
        text: (last?.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join(""),
        ...(last?.errorMessage ? { errorMessage: last.errorMessage } : {}),
        ...(last?.stopReason ? { stopReason: last.stopReason } : {}),
      },
      usage: service.getSessionUsage(),
      sessionText,
    };
  } finally {
    uninstall();
  }
}
