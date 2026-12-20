import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentObservabilityRuntime } from "../../../src/observability/agent-observability";
import { DEFAULT_SETTINGS, mergeSettings, type AgenticChatSettings } from "../../../src/settings-schema";
import type { WebHttpRequest } from "../../../src/tools/web-fetch";

function assistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "openrouter",
    model: "test/model",
    usage: {
      input: 11,
      output: 7,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 18,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    },
    stopReason: "stop",
    timestamp: 2,
  };
}

describe("M6 redacted previews span status", () => {
  it("status message is masked/short like attributes, not raw", async () => {
    const requests: WebHttpRequest[] = [];
    const overrides: Partial<AgenticChatSettings> = {
      observability: {
        ...DEFAULT_SETTINGS.observability,
        enabled: true,
        backend: "otlp",
        endpoint: "https://otel.corp.example/v1/traces",
        payloadMode: "redacted-previews",
      },
    };
    const settings = mergeSettings({ ...DEFAULT_SETTINGS, ...overrides });
    let idCounter = 1;
    let now = 1000;
    const runtime = new AgentObservabilityRuntime({
      getSettings: () => settings,
      fetcher: async (request) => {
        requests.push(request);
        return { status: 200, text: "", headers: {} };
      },
      getSessionContext: () => ({ sessionId: "session-1", sessionPath: "sessions/session-1.jsonl" }),
      now: () => (now += 10),
      random: () => 0,
      idFactory: () => (idCounter++).toString(16).padStart(32, "0"),
    });

    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_start", message: assistantMessage("") });
    runtime.recordApproval({
      decision: "denied",
      toolCallId: "call-1",
      toolName: "read",
      reason: `password=hunter2secret ${"y".repeat(800)} TAILAPPROVAL`,
    });
    runtime.handleAgentEvent({
      type: "message_end",
      message: {
        ...assistantMessage(""),
        stopReason: "error",
        errorMessage: `503 password=errorsecret ${"z".repeat(800)} TAILERROR`,
      } as AgentMessage,
    });
    await runtime.flush();

    expect(requests).toHaveLength(1);
    const body = requests[0].body ?? "";
    expect(body).not.toContain("hunter2secret");
    expect(body).not.toContain("errorsecret");
    expect(body).not.toContain("TAILAPPROVAL");
    expect(body).not.toContain("TAILERROR");
  });
});
