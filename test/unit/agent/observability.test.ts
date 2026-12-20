import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentObservabilityRuntime } from "../../../src/observability/agent-observability";
import { buildOtlpTraceRequest, exportOtlpSpans, OTLP_EXPORT_TIMEOUT_MS, observabilityAuthHeaders, observabilityTraceEndpoint } from "../../../src/observability/otlp";
import {
  DEFAULT_SETTINGS,
  PROVIDERS,
  activeModelId,
  mergeSettings,
  type AgenticChatSettings,
} from "../../../src/settings-schema";
import type { WebFetcher, WebHttpRequest } from "../../../src/tools/web-fetch";
import { addAssistantModelAttributes, addAssistantUsageAttributes, type MutableSpan } from "../../../src/observability/spans";

describe("observability settings and OTLP export", () => {
  it("builds Langfuse OTLP requests without a built-in endpoint", () => {
    const settings = mergeSettings({
      observability: {
        ...DEFAULT_SETTINGS.observability,
        enabled: true,
        backend: "langfuse",
        endpoint: "https://langfuse.corp.example",
      },
    });
    // Runtime secret cache, normally filled by hydrateSettingsSecrets().
    settings.observability.langfusePublicKey = "pk-lf-public";
    settings.observability.langfuseSecretKey = "sk-lf-secret";

    expect(observabilityTraceEndpoint(settings.observability)).toBe(
      "https://langfuse.corp.example/api/public/otel/v1/traces",
    );
    expect(observabilityAuthHeaders(settings.observability)).toMatchObject({
      Authorization: `Basic ${btoa("pk-lf-public:sk-lf-secret")}`,
      "x-langfuse-ingestion-version": "4",
    });

    const request = buildOtlpTraceRequest({
      settings: settings.observability,
      spans: [
        {
          traceId: "1".repeat(32),
          spanId: "2".repeat(16),
          name: "agentic.turn",
          startTimeUnixNano: "1000000",
          endTimeUnixNano: "2000000",
        },
      ],
    });

    expect(request.url).toBe("https://langfuse.corp.example/api/public/otel/v1/traces");
    expect(request.headers?.Authorization).toBe(`Basic ${btoa("pk-lf-public:sk-lf-secret")}`);
    expect(request.headers?.["Content-Type"]).toBe("application/json");
  });

  it("supports generic OTLP endpoints and auth headers", () => {
    const settings = mergeSettings({
      observability: {
        ...DEFAULT_SETTINGS.observability,
        enabled: true,
        backend: "otlp",
        endpoint: "https://otel.corp.example/v1/traces",
        authHeaderName: "Authorization",
      },
    });
    settings.observability.authHeaderValue = "Bearer otel-token";

    expect(observabilityTraceEndpoint(settings.observability)).toBe("https://otel.corp.example/v1/traces");
    expect(observabilityAuthHeaders(settings.observability)).toEqual({ Authorization: "Bearer otel-token" });
  });

  it("keeps error and deny text out of metadata-only traces", async () => {
    const requests: WebHttpRequest[] = [];
    const runtime = runtimeWithRequests(requests, {
      observability: {
        ...DEFAULT_SETTINGS.observability,
        enabled: true,
        backend: "langfuse",
        endpoint: "https://langfuse.corp.example",
        langfusePublicKey: "pk-lf-public",
        langfuseSecretKey: "sk-lf-secret",
        payloadMode: "metadata",
      },
    });

    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_start", message: assistantMessage("") });
    runtime.recordApproval({ decision: "denied", toolCallId: "call-1", toolName: "read", reason: "Diary/2026 secret.md is private" });
    runtime.handleAgentEvent({
      type: "message_end",
      message: { ...assistantMessage(""), stopReason: "error", errorMessage: "400: cannot read Diary/2026 secret.md" },
    });
    await runtime.flush();

    const body = JSON.stringify(JSON.parse(requests[0].body ?? "{}"));
    expect(body).not.toContain("secret.md");
    expect(body).toContain("approval.decision");
  });

  it("exports metadata-only Langfuse traces without prompt or answer text", async () => {
    const requests: WebHttpRequest[] = [];
    const runtime = runtimeWithRequests(requests, {
      observability: {
        ...DEFAULT_SETTINGS.observability,
        enabled: true,
        backend: "langfuse",
        endpoint: "https://langfuse.corp.example",
        langfusePublicKey: "pk-lf-public",
        langfuseSecretKey: "sk-lf-secret",
        payloadMode: "metadata",
      },
    });

    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_end", message: userMessage("secret prompt api_key=hidden") });
    runtime.handleAgentEvent({ type: "message_start", message: assistantMessage("partial") });
    runtime.handleAgentEvent({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "Note.md" } });
    runtime.recordApproval({ decision: "requested", toolCallId: "call-1", toolName: "read" });
    runtime.recordApproval({ decision: "approved", toolCallId: "call-1", toolName: "read" });
    runtime.handleAgentEvent({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "tool result" }] },
      isError: false,
    });
    runtime.handleAgentEvent({ type: "message_end", message: assistantMessage("secret answer sk-should-not-leak") });
    await runtime.flush();

    expect(requests).toHaveLength(1);
    const body = JSON.parse(requests[0].body ?? "{}") as OtlpBody;
    const spans = body.resourceSpans[0].scopeSpans[0].spans;
    expect(spans.map((span) => span.name)).toEqual([
      "agentic.turn",
      "llm.generation",
      "tool.call",
      "approval.decision",
      "approval.decision",
    ]);
    expect(JSON.stringify(body)).not.toContain("secret prompt");
    expect(JSON.stringify(body)).not.toContain("secret answer");
    expect(JSON.stringify(body)).toContain("gen_ai.usage.input_tokens");
    expect(JSON.stringify(body)).toContain("agentic.tool.name");
    expect(runtime.getHealth()).toMatchObject({
      attemptedExports: 1,
      successfulExports: 1,
      failedExports: 0,
      lastStatus: 200,
      lastSpanCount: 5,
    });
  });

  it("exports redacted text previews only when payload mode allows it", async () => {
    const requests: WebHttpRequest[] = [];
    const runtime = runtimeWithRequests(requests, {
      observability: {
        ...DEFAULT_SETTINGS.observability,
        enabled: true,
        backend: "otlp",
        endpoint: "https://otel.corp.example/v1/traces",
        payloadMode: "redacted-previews",
      },
    });

    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_end", message: userMessage("hello access_token=super-secret") });
    runtime.handleAgentEvent({ type: "message_end", message: assistantMessage("answer Bearer supersecrettoken") });
    await runtime.flush();

    expect(requests).toHaveLength(1);
    const exported = JSON.stringify(JSON.parse(requests[0].body ?? "{}"));
    expect(exported).toContain("hello access_token=[redacted]");
    expect(exported).toContain("answer Bearer [redacted]");
    expect(exported).not.toContain("super-secret");
    expect(exported).not.toContain("supersecrettoken");
  });

  it("does not export when sampling drops the turn", async () => {
    const requests: WebHttpRequest[] = [];
    const runtime = runtimeWithRequests(
      requests,
      {
        observability: {
          ...DEFAULT_SETTINGS.observability,
          enabled: true,
          backend: "otlp",
          endpoint: "https://otel.corp.example/v1/traces",
          sampleRate: 0,
        },
      },
      { random: () => 0 },
    );

    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_end", message: assistantMessage("answer") });
    await runtime.flush();

    expect(requests).toHaveLength(0);
    expect(runtime.getHealth()).toMatchObject({
      attemptedExports: 0,
      successfulExports: 0,
      failedExports: 0,
      droppedTraces: 1,
    });
  });

  it("records failed export health without losing the error status", async () => {
    const requests: WebHttpRequest[] = [];
    const runtime = runtimeWithRequests(
      requests,
      {
        observability: {
          ...DEFAULT_SETTINGS.observability,
          enabled: true,
          backend: "otlp",
          endpoint: "https://otel.corp.example/v1/traces",
        },
      },
      { fetcher: async (request) => {
        requests.push(request);
        return { status: 503, text: "unavailable", headers: {} };
      } },
    );

    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_end", message: assistantMessage("answer") });
    await expect(runtime.flush()).rejects.toThrow(/HTTP 503/);

    expect(requests).toHaveLength(1);
    expect(runtime.getHealth()).toMatchObject({
      attemptedExports: 1,
      successfulExports: 0,
      failedExports: 1,
      lastStatus: 503,
    });
    expect(runtime.getHealth().lastError).toContain("HTTP 503");
  });

  it("traces the active model id for every provider in the schema", async () => {
    const modelForProvider = {
      openrouter: "openrouter/model-under-test",
      ollama: "ollama-model-under-test",
      "openai-compatible": "openai-compatible-model-under-test",
    } as const;

    for (const provider of PROVIDERS) {
      const requests: WebHttpRequest[] = [];
      const runtime = runtimeWithRequests(requests, {
        provider,
        openrouterModel: modelForProvider.openrouter,
        ollamaModel: modelForProvider.ollama,
        openaiCompatibleModel: modelForProvider["openai-compatible"],
        observability: {
          ...DEFAULT_SETTINGS.observability,
          enabled: true,
          backend: "otlp",
          endpoint: "https://otel.corp.example/v1/traces",
        },
      });

      runtime.handleAgentEvent({ type: "agent_start" });
      await runtime.flush();

      const body = JSON.parse(requests[0].body ?? "{}") as OtlpBody;
      const attributes = body.resourceSpans[0].scopeSpans[0].spans[0].attributes;
      expect(otlpStringAttribute(attributes, "agentic.model")).toBe(modelForProvider[provider]);
      expect(modelForProvider[provider]).toBe(activeModelId(mergeSettings({
        ...DEFAULT_SETTINGS,
        provider,
        openrouterModel: modelForProvider.openrouter,
        ollamaModel: modelForProvider.ollama,
        openaiCompatibleModel: modelForProvider["openai-compatible"],
      })));
    }
  });

  it("warns once when observability is on but has no endpoint", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const runtime = runtimeWithRequests([], {
        observability: { ...DEFAULT_SETTINGS.observability, enabled: true, backend: "otlp", endpoint: "" },
      });
      runtime.handleAgentEvent({ type: "agent_start" });
      runtime.handleAgentEvent({ type: "agent_start" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/no endpoint/);
    } finally {
      warn.mockRestore();
    }
  });

  it("clears the failure count after a successful export", async () => {
    let fail = true;
    const runtime = runtimeWithRequests(
      [],
      { observability: { ...DEFAULT_SETTINGS.observability, enabled: true, backend: "otlp", endpoint: "https://otel.corp.example/v1/traces" } },
      {
        fetcher: async () => (fail ? { status: 503, text: "", headers: {} } : { status: 200, text: "", headers: {} }),
      },
    );
    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_end", message: assistantMessage("a") });
    await expect(runtime.flush()).rejects.toThrow(/HTTP 503/);
    expect(runtime.getHealth()).toMatchObject({ failedExports: 1 });

    fail = false;
    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_end", message: assistantMessage("b") });
    await runtime.flush();
    expect(runtime.getHealth()).toMatchObject({ failedExports: 0, successfulExports: 1, lastError: null });
  });

  it("exports the next turn while the previous export is still running", async () => {
    let requests = 0;
    let release = (): void => undefined;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = runtimeWithRequests(
      [],
      { observability: { ...DEFAULT_SETTINGS.observability, enabled: true, backend: "otlp", endpoint: "https://otel.corp.example/v1/traces" } },
      {
        fetcher: async () => {
          if (++requests === 1) await first;
          return { status: 200, text: "", headers: {} };
        },
      },
    );
    runtime.handleAgentEvent({ type: "agent_start" });
    const slow = runtime.flush();
    runtime.handleAgentEvent({ type: "agent_start" });
    const next = runtime.flush();
    release();
    await Promise.all([slow, next]);
    expect(requests).toBe(2);
  });

  it("bounds an export that never answers with a timeout", async () => {
    vi.useFakeTimers();
    try {
      const settings = mergeSettings({
        observability: {
          ...DEFAULT_SETTINGS.observability,
          enabled: true,
          backend: "otlp",
          endpoint: "https://otel.corp.example/v1/traces",
        },
      });
      const hanging: WebFetcher = () => new Promise<never>(() => {});
      const pending = exportOtlpSpans(
        {
          settings: settings.observability,
          spans: [{ traceId: "1".repeat(32), spanId: "2".repeat(16), name: "s", startTimeUnixNano: "1", endTimeUnixNano: "2" }],
        },
        hanging,
      );
      const timedOut = expect(pending).rejects.toThrow(/timed out/i);
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      await vi.advanceTimersByTimeAsync(OTLP_EXPORT_TIMEOUT_MS);
      // An assertion, not a test timeout, says the export gave up.
      expect(settled).toBe(true);
      await timedOut;
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call Langfuse until both project keys are configured", async () => {
    const requests: WebHttpRequest[] = [];
    const runtime = runtimeWithRequests(requests, {
      observability: {
        ...DEFAULT_SETTINGS.observability,
        enabled: true,
        backend: "langfuse",
        endpoint: "https://langfuse.corp.example",
        langfusePublicKey: "pk-lf-public",
        langfuseSecretKey: "",
      },
    });

    runtime.handleAgentEvent({ type: "agent_start" });
    runtime.handleAgentEvent({ type: "message_end", message: assistantMessage("answer") });
    await runtime.flush();

    expect(requests).toHaveLength(0);
  });
});

function runtimeWithRequests(
  requests: WebHttpRequest[],
  overrides: Partial<AgenticChatSettings>,
  options: { random?: () => number; fetcher?: WebFetcher } = {},
): AgentObservabilityRuntime {
  let idCounter = 1;
  let now = 1_000;
  const settings = mergeSettings({ ...DEFAULT_SETTINGS, ...overrides });
  // mergeSettings intentionally drops persisted plaintext; fill the runtime
  // secret cache with the values normally loaded by hydrateSettingsSecrets().
  if (overrides.observability) {
    settings.observability.langfusePublicKey = overrides.observability.langfusePublicKey ?? "";
    settings.observability.langfuseSecretKey = overrides.observability.langfuseSecretKey ?? "";
    settings.observability.authHeaderValue = overrides.observability.authHeaderValue ?? "";
  }
  const fetcher: WebFetcher = options.fetcher ?? (async (request) => {
    requests.push(request);
    return { status: 200, text: "", headers: {} };
  });
  return new AgentObservabilityRuntime({
    getSettings: () => settings,
    fetcher,
    getSessionContext: () => ({ sessionId: "session-1", sessionPath: "sessions/session-1.jsonl" }),
    now: () => {
      now += 10;
      return now;
    },
    random: options.random ?? (() => 0),
    idFactory: () => (idCounter++).toString(16).padStart(32, "0"),
  });
}

function userMessage(content: string): AgentMessage {
  return { role: "user", content, timestamp: 1 };
}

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

interface OtlpBody {
  resourceSpans: Array<{
    scopeSpans: Array<{
      spans: Array<{
        name: string;
        attributes?: Array<{ key: string; value: { stringValue?: string } }>;
      }>;
    }>;
  }>;
}

function otlpStringAttribute(
  attributes: Array<{ key: string; value: { stringValue?: string } }> | undefined,
  key: string,
): string | undefined {
  return attributes?.find((attribute) => attribute.key === key)?.value.stringValue;
}

describe("span usage attributes (#625 review)", () => {
  function span(): MutableSpan {
    return { traceId: "t", spanId: "s", name: "gen", startMs: 0, attributes: {} };
  }

  function assistant(over: Partial<AssistantMessage> = {}): AssistantMessage {
    return {
      role: "assistant",
      content: [],
      api: "openai-responses",
      provider: "openai-compatible",
      model: "muse-ember-1.1",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 0,
        reasoning: 3,
        totalTokens: 17,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 0.001, totalFromProvider: true },
      },
      stopReason: "stop",
      timestamp: 1,
      ...over,
    };
  }

  it("records the wire format, reasoning tokens, and a total-only provider cost", () => {
    const s = span();
    const message = assistant();
    addAssistantModelAttributes(s, message, "metadata");
    addAssistantUsageAttributes(s, message);
    expect(s.attributes["agentic.api"]).toBe("openai-responses");
    expect(JSON.parse(String(s.attributes["langfuse.observation.usage_details"]))).toMatchObject({ reasoning: 3 });
    expect(JSON.parse(String(s.attributes["langfuse.observation.cost_details"]))).toEqual({ total: 0.001 });
  });

  it("keeps the full cost split for a catalog estimate", () => {
    const s = span();
    addAssistantUsageAttributes(
      s,
      assistant({ usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 } } }),
    );
    expect(JSON.parse(String(s.attributes["langfuse.observation.cost_details"]))).toEqual({
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      total: 10,
    });
  });
});
