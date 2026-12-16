import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { AgentSubagentRuntime } from "../../../src/agent/subagent-runtime";
import type { AgentRuntimeResources } from "../../../src/agent/runtime-resources";
import type { Subagent } from "../../../src/agent/subagents";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { buildModel } from "../../../src/llm/models";
import { createSubagentTool, SubagentRegistry, type SubagentReport, type SubagentToolDeps } from "../../../src/tools/subagent-tool";
import type { WebFetcher } from "../../../src/tools/web-fetch";
import type { AgentToolCallController } from "../../../src/agent/tool-call-controller";

const TEST_MODEL = buildModel({
  provider: "openrouter",
  modelId: "test/model",
  privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: true },
  ollamaBaseUrl: "http://localhost:11434",
  openaiCompatibleBaseUrl: "http://localhost:3000/api",
  openaiCompatibleApiFormat: "chat-completions",
});

const RESEARCHER: Subagent = { name: "researcher", description: "test", systemPrompt: "research", toolAllowlist: [] };

function assistant(model: Model<"openai-completions">, content: unknown[], stopReason: string) {
  return {
    role: "assistant" as const,
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}

describe("M21: an output-length cut is not a finished report", () => {
  it.fails("A07-M21: settles as error or names the truncation", async () => {
    const streamFn: StreamFn = ((model: Model<"openai-completions">) => {
      const stream = createAssistantMessageEventStream();
      const message = assistant(model, [{ type: "text" as const, text: "partial findings cut mid-sentence" }], "length");
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } } as never);
        stream.push({ type: "done", reason: "length", message } as never);
        stream.end(message as never);
      });
      return stream;
    }) as unknown as StreamFn;

    const reports: SubagentReport[] = [];
    const tool = createSubagentTool({
      getSubagents: () => [RESEARCHER],
      createChildAgent: () =>
        new Agent({ streamFn, initialState: { systemPrompt: "child", model: TEST_MODEL, thinkingLevel: "off", tools: [], messages: [] } }),
      registry: new SubagentRegistry(),
      background: { deliverReport: (report) => reports.push(report) },
    } satisfies SubagentToolDeps);
    await tool.execute("call-1", { agent: "researcher", task: "find X" } as never, undefined);
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    const child = reports[0].details.children[0];
    const named = /truncat|cut off|length|max.*output|incomplete/i.test(`${reports[0].text} ${child.summary ?? ""}`);
    expect(child.status !== "done" || named).toBe(true);
  });
});

describe("M9: a looping child is stopped by the loop guard, not only by hand", () => {
  it.fails("A07-M9: stops after 4 identical batches (ADR 0012 / agent-workflows)", async () => {
    let calls = 0;
    const streamFn: StreamFn = ((model: Model<"openai-completions">) => {
      calls += 1;
      const n = calls;
      const stream = createAssistantMessageEventStream();
      const message =
        n <= 8
          ? assistant(model, [{ type: "toolCall" as const, id: `c${n}`, name: "read", arguments: { path: "Notes/Missing.md" } }], "toolUse")
          : assistant(model, [{ type: "text" as const, text: "finally" }], "stop");
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } } as never);
        stream.push({ type: "done", reason: n <= 8 ? "toolUse" : "stop", message } as never);
        stream.end(message as never);
      });
      return stream;
    }) as unknown as StreamFn;

    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
    const role: Subagent = { name: "editor", description: "Edit notes", systemPrompt: "child prompt", model: "child/model", toolAllowlist: ["read"] };
    const resources: AgentRuntimeResources = {
      skills: [],
      plugins: [],
      subagents: [role],
      instructionsOverlay: "",
      ignoreMatcher: () => false,
      mcpTools: [],
      mcpDiagnostics: [],
    };
    const noopWebFetch: WebFetcher = async () => ({ status: 200, text: "", headers: {} });
    const noopToolCalls: Pick<AgentToolCallController, "beforeToolCall" | "afterToolCall"> = {
      beforeToolCall: async () => undefined,
      afterToolCall: async () => undefined,
    };
    const runtime = new AgentSubagentRuntime({
      app: { vault: {}, workspace: {} } as unknown as App,
      getSettings: () => settings,
      getResources: () => resources,
      buildStreamFn: () => streamFn,
      recordUsage: () => undefined,
      webFetch: noopWebFetch,
      toolCalls: noopToolCalls,
    });
    await runtime.createTool().execute("call-1", { agent: "editor", task: "read the missing note" } as never, undefined);
    await vi.waitFor(() => expect(runtime.registry.runningCount).toBe(0), { timeout: 5000 });
    expect(calls).toBeLessThanOrEqual(4);
  });
});
