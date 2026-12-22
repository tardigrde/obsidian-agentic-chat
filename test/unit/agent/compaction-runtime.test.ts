import { describe, expect, it, vi } from "vitest";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { AgentCompactionRuntime, type SummarizeFn } from "../../../src/agent/compaction-runtime";
import { AgentSessionActions, CompactionNotLiveError, type AgentSessionActionsRuntime } from "../../../src/agent/session-actions";
import type { AgentModel } from "../../../src/llm/models";
import type { ActiveChatModelContext } from "../../../src/agent/chat-model";
import { AgentStreamRuntime } from "../../../src/agent/stream-runtime";
import { buildSummaryMessage, estimateContextUsage, getCompactedUsage, isSummaryMessage } from "../../../src/agent/compaction";
import { sumSessionUsage } from "../../../src/agent/session-usage";
import { agentSessionUsage } from "../../../src/agent/service-readouts";
import { emptyUsage } from "../../../src/agent/usage";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { activeModelConfig, DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { managerCompactionTarget } from "../../helpers/compaction-target";

const DEFAULTS = { provider: "openrouter", modelId: "test/model", thinkingLevel: "off" as const };

function settings(overrides: Partial<AgenticChatSettings> = {}): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    openrouterModel: "test/model",
    ...overrides,
    compaction: { ...DEFAULT_SETTINGS.compaction, ...(overrides.compaction ?? {}) },
  };
}

function usage(totalTokens: number, totalCost = 0, input = totalTokens): Usage {
  return {
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: totalCost },
  };
}

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistant(text: string, tokenUsage: Usage): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    usage: tokenUsage,
    stopReason: "stop",
    timestamp: 2,
  } as AgentMessage;
}

async function setup(
  options: {
    settings?: AgenticChatSettings;
    summarize?: SummarizeFn | null;
    buildStreamFn?: () => StreamFn;
    messages?: AgentMessage[];
    recordUsage?: (usage: Usage) => void;
    spendCapReason?: () => string | undefined;
    getActiveModel?: () => ActiveChatModelContext;
  } = {},
): Promise<{ adapter: MemoryAdapter; manager: ObsidianSessionManager; runtime: AgentCompactionRuntime; path: string }> {
  const adapter = new MemoryAdapter();
  const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  const info = await manager.createSession(DEFAULTS);
  for (const message of options.messages ?? largeTranscript()) await manager.appendMessage(message);
  const runtime = new AgentCompactionRuntime({
    getSettings: () => options.settings ?? settings(),
    session: managerCompactionTarget(manager),
    buildStreamFn: options.buildStreamFn ?? (() => new AgentStreamRuntime({ getSettings: () => options.settings ?? settings() }).buildStreamFn()),
    summarize: options.summarize === null ? undefined : options.summarize ?? (async () => "Summary of earlier turns."),
    recordUsage: options.recordUsage ?? (() => undefined),
    spendCapReason: options.spendCapReason ?? (() => undefined),
    ...(options.getActiveModel ? { getActiveModel: options.getActiveModel } : {}),
  });
  return { adapter, manager, runtime, path: info.path };
}

function largeTranscript(): AgentMessage[] {
  return [
    user("u".repeat(4_000)),
    assistant("a".repeat(4_000), usage(10, 0.01)),
    user("v".repeat(4_000)),
    assistant("b".repeat(4_000), usage(20, 0.02)),
    user("w".repeat(4_000)),
    assistant("c".repeat(4_000), usage(30, 0.03)),
    user("x".repeat(4_000)),
    assistant("d".repeat(4_000), usage(40, 0.04)),
    user("y".repeat(4_000)),
    assistant("e".repeat(4_000), usage(1_000, 0.05)),
  ];
}

/** A summary stream that answers each call with the next scripted reply (#627: billed usage per call). */
function scriptedSummaryStream(
  replies: Array<{ stopReason: "stop" | "error" | "aborted"; usage: Usage; text?: string }>,
): { streamFn: StreamFn; calls: () => number } {
  let calls = 0;
  const streamFn = ((model: Model<"openai-completions">) => {
    const reply = replies[Math.min(calls, replies.length - 1)];
    calls += 1;
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content:
        reply.stopReason === "stop"
          ? [{ type: "text" as const, text: reply.text ?? `chunk summary ${calls}` }]
          : [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: reply.usage,
      stopReason: reply.stopReason,
      ...(reply.stopReason === "stop" ? {} : { errorMessage: "upstream failed" }),
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...message, content: [] } });
      if (reply.stopReason === "stop") stream.push({ type: "done", reason: "stop", message });
      else stream.push({ type: "error", reason: reply.stopReason, error: message });
      stream.end(message);
    });
    return stream;
  }) as unknown as StreamFn;
  return { streamFn, calls: () => calls };
}

function sessionTotal(manager: ObsidianSessionManager): Usage {
  return agentSessionUsage({
    messages: manager.buildSessionContext().messages,
    subagentUsage: emptyUsage(),
    persistedCompactionUsage: manager.compactionUsageEntries(),
  });
}

/** The notice the removed turn cap (pre-U4) saved into sessions. */
const LEGACY_TURN_CAP_NOTICE = "Turn cap: stopped after 25 assistant turns. Send another message to continue.";

describe("AgentCompactionRuntime", () => {
  it("A06-M13: summarizer uses the planned model and thinking level for the pass", async () => {
    const captured: Array<{ model: string; reasoning?: unknown }> = [];
    const base = scriptedSummaryStream([{ stopReason: "stop", usage: usage(1) }]);
    const streamFn = ((model: Model<"openai-completions">, context: TranscriptContext, options?: SimpleStreamOptions) => {
      captured.push({ model: model.id, reasoning: (options as { reasoning?: unknown } | undefined)?.reasoning });
      return base.streamFn(model, context, options);
    }) as unknown as StreamFn;
    const { runtime } = await setup({ summarize: null, buildStreamFn: () => streamFn });
    const planned = {
      id: "planned/model",
      provider: "openrouter",
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
      name: "Planned",
    } as unknown as AgentModel;
    const result = await runtime.compactWithResult(largeTranscript(), 32_000, { force: true, model: planned, thinkingLevel: "high" });
    expect(result.status).toBe("compacted");
    expect(captured[0]).toEqual({ model: "planned/model", reasoning: "high" });
  });

  it("sends the planned model's provider key, not the key of a provider the chat switched to (#782)", async () => {
    const keys: unknown[] = [];
    const base = scriptedSummaryStream([{ stopReason: "stop", usage: usage(1) }]);
    const streamFn = ((model: Model<"openai-completions">, context: TranscriptContext, options?: SimpleStreamOptions) => {
      keys.push(options?.apiKey);
      return base.streamFn(model, context, options);
    }) as unknown as StreamFn;
    const chatSettings = settings({ openrouterApiKey: "or-key", openaiCompatibleApiKey: "gw-key" });
    const { runtime } = await setup({
      settings: chatSettings,
      summarize: null,
      buildStreamFn: () => streamFn,
      // The chat moved to the gateway after the pass was planned on OpenRouter.
      getActiveModel: () => ({
        provider: "openai-compatible",
        modelConfig: { ...activeModelConfig(chatSettings), provider: "openai-compatible", modelId: "gw/model" },
        thinkingLevel: "off",
      }),
    });
    const planned = {
      id: "planned/model",
      provider: "openrouter",
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
      name: "Planned",
    } as unknown as AgentModel;
    const result = await runtime.compactWithResult(largeTranscript(), 32_000, { force: true, model: planned, thinkingLevel: "off" });
    expect(result.status).toBe("compacted");
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys)).toEqual(new Set(["or-key"]));
  });

  it("summarizes, carries dropped usage, appends the compaction, and returns the compacted transcript", async () => {
    const { adapter, runtime, path } = await setup();
    const compacted = await runtime.compact(largeTranscript(), 1_000);

    expect(compacted).not.toBeNull();
    expect(isSummaryMessage(compacted![0])).toBe(true);
    expect(JSON.stringify(compacted![0])).toContain("Summary of earlier turns.");
    // With a 1k-token context window and default 30% keep budget, the planner
    // falls back to keeping only the final turn, so usage from four assistant
    // turns is carried onto the replacement summary.
    expect(getCompactedUsage(compacted![0])).toMatchObject({ totalTokens: 100, cost: { total: 0.1 } });
    expect(compacted!.slice(1).map((message) => message.role)).toEqual(["user", "assistant"]);

    const entries = parseSessionEntries(adapter.files.get(path) ?? "");
    // The old transcript stays in the file; one compaction record carries the
    // summary and names the first kept message entry.
    expect(entries.filter((entry) => entry.type === "message")).toHaveLength(10);
    const compaction = entries.find((entry) => entry.type === "compaction");
    expect(compaction).toMatchObject({
      type: "compaction",
      summary: { role: "user" },
      firstKeptEntryId: expect.any(String),
    });
    expect((compaction as { summary: AgentMessage }).summary).toEqual(compacted![0]);
  });

  it("manual compaction keeps the latest turn instead of filling the automatic keep budget", async () => {
    let summarized = "";
    const { runtime } = await setup({
      summarize: async (messages) => {
        summarized = JSON.stringify(messages);
        return "Summary of earlier turns.";
      },
    });
    const transcript = [
      user("first turn ".repeat(200)),
      assistant("first answer ".repeat(200), usage(10, 0.01)),
      user("second turn ".repeat(200)),
      assistant("second answer ".repeat(200), usage(20, 0.02)),
      user("third turn"),
      assistant("third answer", usage(30, 0.03)),
    ];

    const compacted = await runtime.compact(transcript, 1_000_000, { force: true });

    expect(compacted).not.toBeNull();
    // keepFraction: 0 keeps the final user turn and its answer, never a wide
    // automatic keep budget that leaves most of the transcript unsummarized.
    expect(compacted!.slice(1).map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(compacted!.slice(1))).toContain("third turn");
    expect(summarized).toContain("first turn");
    expect(summarized).toContain("second turn");
    expect(summarized).not.toContain("third turn");
  });

  it("does not replace an existing summary when a second manual compaction has nothing new to fold", async () => {
    let summarizeCalls = 0;
    const { adapter, runtime, path } = await setup({
      summarize: async () => {
        summarizeCalls += 1;
        return "Summary of earlier turns.";
      },
    });
    const transcript = [
      user("first turn ".repeat(200)),
      assistant("first answer ".repeat(200), usage(10, 0.01)),
      user("second turn ".repeat(200)),
      assistant("second answer ".repeat(200), usage(20, 0.02)),
      user("third turn"),
      assistant("third answer", usage(30, 0.03)),
    ];
    const first = await runtime.compact(transcript, 1_000_000, { force: true });
    expect(first).not.toBeNull();
    const afterFirst = adapter.files.get(path);

    const second = await runtime.compactWithResult(first!, 1_000_000, { force: true });

    expect(second).toMatchObject({
      status: "skipped",
      message: expect.stringContaining("Nothing to compact"),
    });
    expect(summarizeCalls).toBe(1);
    expect(adapter.files.get(path)).toBe(afterFirst);
  });

  it("does not commit when the estimate after compaction is not lower than before", async () => {
    const { adapter, runtime, path } = await setup({
      // A summary larger than the turns it replaces: the exact loop the user
      // saw as an unchanged 23,678 -> 23,678 result.
      summarize: async () => "x".repeat(100_000),
    });
    const transcript = [
      user("a".repeat(1_000)),
      assistant("b".repeat(1_000), usage(10, 0.01)),
      user("c".repeat(1_000)),
      assistant("d".repeat(1_000), usage(20, 0.02)),
    ];
    const before = adapter.files.get(path);

    const result = await runtime.compactWithResult(transcript, 1_000_000, { force: true });

    expect(result).toMatchObject({
      status: "skipped",
      reason: "no_gain",
      message: expect.stringContaining("not smaller"),
    });
    expect(adapter.files.get(path)).toBe(before);
  });

  it("does not commit a summary exactly as large as the turns it replaces", async () => {
    const transcript = [
      user("a".repeat(1_000)),
      assistant("b".repeat(1_000), usage(10, 0.01)),
      user("c"),
      assistant("d", usage(20, 0.02)),
    ];
    const before = estimateContextUsage(transcript);
    const sameSize = Array.from({ length: 4_000 }, (_, length) => length).find(
      (length) => estimateContextUsage([buildSummaryMessage("x".repeat(length), 0), ...transcript.slice(2)]) === before,
    );
    expect(sameSize).toBeDefined();
    const { adapter, runtime, path } = await setup({ summarize: async () => "x".repeat(sameSize!) });
    const unchanged = adapter.files.get(path);

    const result = await runtime.compactWithResult(transcript, 1_000_000, { force: true });

    expect(result).toMatchObject({ status: "skipped", reason: "no_gain", message: expect.stringContaining(`${before} → ${before}`) });
    expect(adapter.files.get(path)).toBe(unchanged);
  });

  it("a second manual compaction folds the new turns together with the earlier summary", async () => {
    const folded: string[] = [];
    const { runtime } = await setup({
      summarize: async (messages) => {
        folded.push(JSON.stringify(messages));
        return `Summary ${folded.length}.`;
      },
    });
    const first = await runtime.compact(
      [user("first turn ".repeat(200)), assistant("first answer ".repeat(200), usage(10, 0.01)), user("second turn"), assistant("second answer", usage(20, 0.02))],
      1_000_000,
      { force: true },
    );
    expect(first).not.toBeNull();
    const later = [...first!, user("third turn ".repeat(200)), assistant("third answer ".repeat(200), usage(30, 0.03)), user("fourth turn"), assistant("fourth answer", usage(40, 0.04))];

    const second = await runtime.compactWithResult(later, 1_000_000, { force: true });

    expect(second).toMatchObject({ status: "compacted" });
    expect(folded).toHaveLength(2);
    expect(folded[1]).toContain("Summary 1.");
    expect(folded[1]).toContain("third turn");
    expect(folded[1]).not.toContain("fourth turn");
  });

  it("preserves artifact cache references on the summary message", async () => {
    const artifactResult = {
      role: "toolResult",
      toolName: "read",
      toolCallId: "read-1",
      isError: false,
      content: [
        {
          type: "text",
          text: "Read result: [src/large.txt lines 1-600](artifact:artifact-1)",
        },
      ],
      details: {
        action: "read",
        path: "src/large.txt",
        sourceArtifactId: "artifact-1",
        sourceArtifactCitation: "[src/large.txt lines 1-600](artifact:artifact-1)",
        cached: true,
      },
      timestamp: 2,
    } as unknown as AgentMessage;
    const transcript = [
      user("u".repeat(4_000)),
      artifactResult,
      assistant("a".repeat(4_000), usage(10, 0.01)),
      user("v".repeat(4_000)),
      assistant("b".repeat(4_000), usage(20, 0.02)),
      user("w".repeat(4_000)),
      assistant("c".repeat(4_000), usage(30, 0.03)),
      user("kept turn"),
      assistant("kept answer", usage(40, 0.04)),
    ];
    const { adapter, runtime, path } = await setup({ messages: transcript });

    const compacted = await runtime.compact(transcript, 1_000);

    expect(compacted).not.toBeNull();
    expect(compacted![0]).toMatchObject({
      compactionManifest: {
        artifacts: [
          {
            id: "artifact-1",
            citation: "[src/large.txt lines 1-600](artifact:artifact-1)",
            sourceToolName: "read",
          },
        ],
      },
    });
    expect(JSON.stringify(compacted![0])).toContain("Preserved Artifact References");

    const persistedSummary = parseSessionEntries(adapter.files.get(path) ?? "").find(
      (entry) => entry.type === "compaction",
    );
    expect(persistedSummary).toMatchObject({
      type: "compaction",
      summary: {
        compactionManifest: {
          artifacts: [{ id: "artifact-1" }],
        },
      },
    });
  });

  it("returns null and leaves the session untouched when no compaction plan is needed", async () => {
    const { adapter, runtime, path } = await setup();
    const before = adapter.files.get(path);

    const compacted = await runtime.compact([user("short"), assistant("ok", usage(1))], 400);

    expect(compacted).toBeNull();
    expect(adapter.files.get(path)).toBe(before);
  });

  it("returns a skipped reason when no compaction plan is available", async () => {
    const { runtime } = await setup();

    const result = await runtime.compactWithResult([user("short"), assistant("ok", usage(1))], 400);

    expect(result).toMatchObject({
      status: "skipped",
      reason: "no_plan",
      message: expect.stringContaining("Need at least two user turns"),
    });
  });

  it("returns null and leaves the session untouched when summarization yields no text", async () => {
    const { adapter, runtime, path } = await setup({ summarize: async () => "   " });
    const before = adapter.files.get(path);

    const compacted = await runtime.compact(largeTranscript(), 400);

    expect(compacted).toBeNull();
    expect(adapter.files.get(path)).toBe(before);
  });

  it("returns a skipped reason when summarization yields no text", async () => {
    const { runtime } = await setup({ summarize: async () => "   " });

    const result = await runtime.compactWithResult(largeTranscript(), 400);

    expect(result).toMatchObject({
      status: "skipped",
      reason: "summary_empty",
      message: expect.stringContaining("returned no text"),
    });
  });

  it("returns a skipped reason when summarization fails", async () => {
    const { adapter, runtime, path } = await setup({
      summarize: async () => {
        throw new Error("summary exploded");
      },
    });
    const before = adapter.files.get(path);

    const result = await runtime.compactWithResult(largeTranscript(), 400);

    expect(result).toMatchObject({
      status: "skipped",
      reason: "summary_failed",
      message: expect.stringContaining("summary exploded"),
    });
    expect(adapter.files.get(path)).toBe(before);
  });

  it("aborts an in-flight summary call when the caller stops and commits nothing", async () => {
    let summarizeSignal: AbortSignal | undefined;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { adapter, runtime, path } = await setup({
      summarize: async (_messages, signal) => {
        summarizeSignal = signal;
        started();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return "Late summary.";
      },
    });
    const before = adapter.files.get(path);
    const controller = new AbortController();

    const pending = runtime.compactWithResult(largeTranscript(), 1_000, { signal: controller.signal });
    await startedPromise;
    controller.abort();
    const result = await pending;

    expect(summarizeSignal?.aborted).toBe(true);
    expect(result).toMatchObject({ status: "skipped", reason: "aborted", costUsd: 0 });
    expect(adapter.files.get(path)).toBe(before);
  });

  it("counts the billed cost of a caller-stopped summary pass and saves its usage (#669)", async () => {
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const streamFn = ((model: Model<"openai-completions">, _context: TranscriptContext, options?: SimpleStreamOptions) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: usage(30, 0.03),
        stopReason: "aborted" as const,
        errorMessage: "aborted",
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        started();
        const abort = () => {
          stream.push({ type: "error", reason: "aborted", error: message });
          stream.end(message);
        };
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener("abort", abort, { once: true });
      });
      return stream;
    }) as unknown as StreamFn;
    const { manager, runtime } = await setup({ summarize: null, buildStreamFn: () => streamFn });
    const before = sessionTotal(manager).cost?.total ?? 0;
    const controller = new AbortController();
    const pending = runtime.compactWithResult(largeTranscript(), 128_000, { force: true, signal: controller.signal });
    await startedPromise;
    controller.abort();
    const result = await pending;

    expect(result).toMatchObject({ status: "skipped", reason: "aborted", costUsd: 0.03 });
    expect(manager.compactionUsageEntries()).toHaveLength(1);
    expect(sessionTotal(manager).cost?.total ?? 0).toBeCloseTo(before + 0.03, 6);
  });

  it("makes no summary call when the caller already stopped", async () => {
    let calls = 0;
    const { runtime } = await setup({
      summarize: async () => {
        calls += 1;
        return "Never used.";
      },
    });
    const result = await runtime.compactWithResult(largeTranscript(), 1_000, { signal: AbortSignal.abort() });

    expect(calls).toBe(0);
    expect(result).toMatchObject({ status: "skipped", reason: "aborted", costUsd: 0 });
  });

  it("abort() cancels an in-flight pass and keeps the runtime closed for later starts", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let summarizeSignal: AbortSignal | undefined;
    let summarizeCalls = 0;
    const { adapter, runtime, path } = await setup({
      summarize: async (_messages, signal) => {
        summarizeCalls += 1;
        summarizeSignal = signal;
        started();
        await gate;
        return "Late summary.";
      },
    });
    const before = adapter.files.get(path);
    const inFlight = runtime.compactWithResult(largeTranscript(), 1_000, { force: true });
    await startedPromise;
    runtime.abort();
    release();
    const first = await inFlight;

    expect(summarizeSignal?.aborted).toBe(true);
    expect(first).toMatchObject({ status: "skipped", reason: "aborted" });
    const later = await runtime.compactWithResult(largeTranscript(), 1_000, { force: true });
    expect(later).toMatchObject({ status: "skipped", reason: "summary_failed" });
    expect(summarizeCalls).toBe(1);
    expect(adapter.files.get(path)).toBe(before);
  });

  it("abort() before any pass prevents a later pass from starting or committing", async () => {
    let summarizeCalls = 0;
    const { adapter, runtime, path } = await setup({
      summarize: async () => {
        summarizeCalls += 1;
        return "Late summary.";
      },
    });
    const before = adapter.files.get(path);
    runtime.abort();

    const result = await runtime.compactWithResult(largeTranscript(), 1_000, { force: true });

    expect(result).toMatchObject({ status: "skipped", reason: "summary_failed" });
    expect(summarizeCalls).toBe(0);
    expect(adapter.files.get(path)).toBe(before);
  });

  it("passes manual compaction instructions to the summarizer", async () => {
    let received: string | undefined;
    const { runtime } = await setup({
      summarize: async (_messages, _signal, customInstructions) => {
        received = customInstructions;
        return "Focused summary.";
      },
    });

    const compacted = await runtime.compact(largeTranscript(), 100_000, {
      force: true,
      customInstructions: "preserve the roadmap decisions",
    });

    expect(compacted).not.toBeNull();
    expect(received).toBe("preserve the roadmap decisions");
  });

  it("returns busy instead of silently dropping manual instructions", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { runtime } = await setup({
      summarize: async (_messages, _signal, customInstructions) => {
        calls += 1;
        started();
        await gate;
        return customInstructions ? "Manual summary." : "Auto summary.";
      },
    });

    const auto = runtime.compactWithResult(largeTranscript(), 1_000);
    await startedPromise;
    const manual = runtime.compactWithResult(largeTranscript(), 1_000, {
      force: true,
      customInstructions: "preserve the roadmap decisions",
    });
    // Release before awaiting the manual call. On the parent it joins the auto
    // run, so awaiting first would deadlock instead of failing the assertion.
    release();
    const manualResult = await manual;

    expect(manualResult).toMatchObject({
      status: "skipped",
      reason: "busy",
      message: expect.stringContaining("already running"),
    });
    expect(calls).toBe(1);
    await expect(auto).resolves.toMatchObject({ status: "compacted" });
  });

  it("summarizes model chunks through the configured stream function", async () => {
    let seenContext: TranscriptContext | undefined;
    let seenOptions: SimpleStreamOptions | undefined;
    const streamFn = ((model: Model<"openai-completions">, context: TranscriptContext, options?: SimpleStreamOptions) => {
      seenContext = context;
      seenOptions = options;
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Stream summary." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: usage(2),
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
    const { runtime } = await setup({
      summarize: null,
      buildStreamFn: () => streamFn,
    });

    const result = await runtime.compactWithResult(largeTranscript(), 128_000, {
      force: true,
      customInstructions: "preserve the roadmap decisions",
    });

    expect(result.status).toBe("compacted");
    expect(seenOptions).toMatchObject({
      apiKey: "test-key",
      headers: expect.objectContaining({
        "HTTP-Referer": "https://github.com/tardigrde/obsidian-agentic-chat",
        "X-Title": "Obsidian Agentic Chat",
      }),
    });
    // pi 1.0.0 hands stream functions a `TranscriptContext`, so the prompt is
    // replayed out of the transcript's system messages.
    expect(seenContext).toBeDefined();
    expect(getCurrentSystemPrompt(seenContext!.messages)).toContain("context summarization assistant");
    expect(JSON.stringify(seenContext!.messages)).toContain("Additional instructions: preserve the roadmap decisions");
  });

  it("keeps guard stop notices out of the summary prompt (#283)", async () => {
    const { buildStopNoticeMessage } = await import("../../../src/agent/stop-notice");
    const prompts: string[] = [];
    const streamFn = ((model: Model<"openai-completions">, context: TranscriptContext) => {
      prompts.push(JSON.stringify(context.messages));
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Stream summary." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: usage(2),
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
    const transcript = largeTranscript();
    // A capped run saved before U4 removed the cap: the notice lands in the summarized part.
    transcript.splice(2, 0, buildStopNoticeMessage(LEGACY_TURN_CAP_NOTICE));
    const { runtime } = await setup({ summarize: null, buildStreamFn: () => streamFn, messages: transcript });

    const result = await runtime.compactWithResult(transcript, 128_000, { force: true });

    expect(result.status).toBe("compacted");
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.join("\n")).toContain("aaaa");
    expect(prompts.join("\n")).not.toContain("Turn cap: stopped");
  });

  it("records a failed summary call's billed usage and leaves the transcript unchanged (#627)", async () => {
    for (const stopReason of ["error", "aborted"] as const) {
      const recorded: Usage[] = [];
      const { streamFn } = scriptedSummaryStream([{ stopReason, usage: usage(7, 0.07) }]);
      const { runtime } = await setup({ summarize: null, buildStreamFn: () => streamFn, recordUsage: (u) => recorded.push(u) });

      const result = await runtime.compactWithResult(largeTranscript(), 128_000, { force: true });

      expect(result).toMatchObject({ status: "skipped", reason: "summary_failed" });
      expect(recorded.map((u) => u.cost.total)).toEqual([0.07]);
    }
  });

  it("records every chunk's usage and carries their sum on the summary (#627)", async () => {
    const recorded: Usage[] = [];
    const { streamFn, calls } = scriptedSummaryStream([
      { stopReason: "stop", usage: usage(1_000, 0.001) },
      { stopReason: "stop", usage: usage(2_000, 0.002) },
      { stopReason: "stop", usage: usage(3_000, 0.003) },
    ]);
    const { runtime } = await setup({ summarize: null, buildStreamFn: () => streamFn, recordUsage: (u) => recorded.push(u) });

    const compacted = await runtime.compact(largeTranscript(), 10_000, { force: true });

    expect(compacted).not.toBeNull();
    expect(calls()).toBeGreaterThan(1);
    expect(recorded).toHaveLength(calls());
    const chunkTokens = recorded.reduce((sum, u) => sum + u.totalTokens, 0);
    const chunkCost = recorded.reduce((sum, u) => sum + u.cost.total, 0);
    // The folded turns (10 + 20 + 30 + 40 tokens, $0.10) plus every summary call, each once.
    expect(getCompactedUsage(compacted![0])?.totalTokens).toBe(100 + chunkTokens);
    expect(getCompactedUsage(compacted![0])?.cost.total).toBeCloseTo(0.1 + chunkCost, 6);
  });

  it("makes no summary call once a spend cap is reached (#627)", async () => {
    const { streamFn, calls } = scriptedSummaryStream([{ stopReason: "stop", usage: usage(1, 0.001) }]);
    const { runtime } = await setup({ summarize: null, buildStreamFn: () => streamFn, spendCapReason: () => "Spend cap reached." });

    const result = await runtime.compactWithResult(largeTranscript(), 128_000, { force: true });

    expect(result).toMatchObject({ status: "skipped", reason: "spend_cap", message: "Nothing compacted. Spend cap reached." });
    expect(calls()).toBe(0);
  });

  it("summarizes oversized compaction inputs in ordered chunks", async () => {
    const calls: Array<{ messages: number; previousSummary?: string }> = [];
    const { runtime } = await setup({
      summarize: async (messages, _signal, _customInstructions, previousSummary) => {
        calls.push({ messages: messages.length, previousSummary });
        return `summary-${calls.length}`;
      },
    });

    const compacted = await runtime.compact(largeTranscript(), 10_000, { force: true });

    expect(compacted).not.toBeNull();
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0].previousSummary).toBeUndefined();
    expect(calls[1].previousSummary).toBe("summary-1");
    expect(JSON.stringify(compacted![0])).toContain("summary-");
  });

  it("rejects compaction when the active session changes during summarization", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { adapter, manager, runtime, path } = await setup({
      summarize: async () => {
        started();
        await gate;
        return "Late summary.";
      },
    });
    const second = await manager.createSession(DEFAULTS);
    await manager.loadSession(path);
    const secondBefore = adapter.files.get(second.path);

    const compaction = runtime.compactWithResult(largeTranscript(), 100_000, { force: true });
    await startedPromise;
    await manager.loadSession(second.path);
    release();

    await expect(compaction).rejects.toThrow(/session changed/i);
    expect(adapter.files.get(second.path)).toBe(secondBefore);
  });

  it("coalesces concurrent automatic compactions into one append", async () => {
    let summarizeCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { manager, runtime } = await setup({
      summarize: async () => {
        summarizeCalls += 1;
        await gate;
        return "Single summary.";
      },
    });
    const append = vi.spyOn(manager, "appendCompaction");

    const first = runtime.compactWithResult(largeTranscript(), 1_000);
    const second = runtime.compactWithResult(largeTranscript(), 1_000);
    release();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    // One pass can make several chunked summarize calls; one append proves
    // the second caller joined instead of starting a second pass.
    expect(summarizeCalls).toBeGreaterThan(0);
    expect(append).toHaveBeenCalledTimes(1);
    expect(firstResult.status).toBe("compacted");
    expect(secondResult).toEqual(firstResult);
  });

  it("records discarded summary calls in compaction_usage entries the total counts, also after reload (#669)", async () => {
    const cases: Array<{
      name: string;
      reply: { stopReason: "stop" | "error" | "aborted"; usage: Usage; text?: string };
      reason: string;
    }> = [
      { name: "summary_failed", reply: { stopReason: "error", usage: usage(7, 0.07) }, reason: "summary_failed" },
      { name: "summary_empty", reply: { stopReason: "stop", usage: usage(5, 0.05), text: "   " }, reason: "summary_empty" },
      { name: "aborted", reply: { stopReason: "aborted", usage: usage(3, 0.03) }, reason: "summary_failed" },
      { name: "no_gain", reply: { stopReason: "stop", usage: usage(9, 0.09), text: "x".repeat(100_000) }, reason: "no_gain" },
    ];
    for (const item of cases) {
      const { streamFn } = scriptedSummaryStream([item.reply]);
      const { adapter, manager, runtime, path } = await setup({ summarize: null, buildStreamFn: () => streamFn });
      const before = sessionTotal(manager);
      const result = await runtime.compactWithResult(largeTranscript(), 128_000, { force: true });

      expect(result, item.name).toMatchObject({ status: "skipped", reason: item.reason });
      const entries = parseSessionEntries(adapter.files.get(path) ?? "").filter(
        (entry) => entry.type === "compaction_usage",
      );
      expect(entries, item.name).toHaveLength(1);
      const after = sessionTotal(manager);
      expect(after.cost?.total ?? 0, item.name).toBeCloseTo(
        (before.cost?.total ?? 0) + (item.reply.usage.cost?.total ?? 0),
        6,
      );
      expect(after.totalTokens, item.name).toBe(
        (before.totalTokens ?? 0) + (item.reply.usage.totalTokens ?? 0),
      );
      const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
      await reloaded.loadSession(path);
      expect(sessionTotal(reloaded).cost?.total ?? 0, `${item.name} after reload`).toBeCloseTo(
        after.cost?.total ?? 0,
        6,
      );
    }
  });

  it("records every billed call of a partly done multi-chunk pass that is discarded (#669)", async () => {
    const { streamFn, calls } = scriptedSummaryStream([
      { stopReason: "stop", usage: usage(1_000, 0.001) },
      { stopReason: "error", usage: usage(2_000, 0.002) },
    ]);
    const { adapter, manager, runtime, path } = await setup({ summarize: null, buildStreamFn: () => streamFn });
    const before = sessionTotal(manager);

    const result = await runtime.compactWithResult(largeTranscript(), 10_000, { force: true });

    expect(result).toMatchObject({ status: "skipped", reason: "summary_failed" });
    expect(calls()).toBe(2);
    const entries = parseSessionEntries(adapter.files.get(path) ?? "").filter(
      (entry) => entry.type === "compaction_usage",
    );
    expect(entries).toHaveLength(2);
    expect(manager.compactionUsageEntries()).toHaveLength(2);
    expect(sessionTotal(manager).cost?.total ?? 0).toBeCloseTo((before.cost?.total ?? 0) + 0.003, 6);
  });

  it("counts a committed compaction's summary calls once and writes no compaction_usage entries (#669)", async () => {
    const recorded: Usage[] = [];
    const { streamFn, calls } = scriptedSummaryStream([
      { stopReason: "stop", usage: usage(1_000, 0.001) },
      { stopReason: "stop", usage: usage(2_000, 0.002) },
      { stopReason: "stop", usage: usage(3_000, 0.003) },
    ]);
    const { adapter, manager, runtime, path } = await setup({
      summarize: null,
      buildStreamFn: () => streamFn,
      recordUsage: (u) => recorded.push(u),
    });

    const result = await runtime.compactWithResult(largeTranscript(), 10_000, { force: true });

    expect(result.status).toBe("compacted");
    if (result.status !== "compacted") return;
    expect(calls()).toBeGreaterThan(1);
    const entries = parseSessionEntries(adapter.files.get(path) ?? "");
    expect(entries.filter((entry) => entry.type === "compaction_usage")).toHaveLength(0);
    expect(manager.compactionUsageEntries()).toEqual([]);
    expect(sessionTotal(manager).cost?.total ?? 0).toBeCloseTo(
      sumSessionUsage(result.messages).cost?.total ?? 0,
      10,
    );
    expect(getCompactedUsage(result.messages[0])?.cost.total).toBeCloseTo(
      0.1 + recorded.reduce((sum, u) => sum + (u.cost?.total ?? 0), 0),
      6,
    );
  });

  it("writes a discarded summary call's usage to the session the pass belonged to, not a swapped-in session (#669)", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const streamFn = ((model: Model<"openai-completions">) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Late summary." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: usage(8, 0.08),
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      queueMicrotask(async () => {
        started();
        await gate;
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    }) as unknown as StreamFn;
    const { adapter, manager, runtime, path } = await setup({ summarize: null, buildStreamFn: () => streamFn });
    const before = sessionTotal(manager).cost?.total ?? 0;
    const second = await manager.createSession(DEFAULTS);
    await manager.loadSession(path);

    const compaction = runtime.compactWithResult(largeTranscript(), 128_000, { force: true });
    await startedPromise;
    await manager.loadSession(second.path);
    release();

    await expect(compaction).rejects.toThrow(/session changed/i);
    const original = parseSessionEntries(adapter.files.get(path) ?? "").filter(
      (entry) => entry.type === "compaction_usage",
    );
    expect(original).toHaveLength(1);
    expect(
      parseSessionEntries(adapter.files.get(second.path) ?? "").filter((entry) => entry.type === "compaction_usage"),
    ).toHaveLength(0);
    expect(sessionTotal(manager).cost?.total ?? 0).toBeCloseTo(0, 6);
    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(path);
    expect(sessionTotal(reloaded).cost?.total ?? 0).toBeCloseTo(before + 0.08, 6);
  });

  it("keeps a discarded compaction_usage entry across a session rewrite (#669)", async () => {
    const { streamFn } = scriptedSummaryStream([{ stopReason: "error", usage: usage(7, 0.07) }]);
    const { adapter, manager, runtime, path } = await setup({ summarize: null, buildStreamFn: () => streamFn });
    const before = sessionTotal(manager).cost?.total ?? 0;
    const result = await runtime.compactWithResult(largeTranscript(), 128_000, { force: true });
    expect(result).toMatchObject({ status: "skipped", reason: "summary_failed" });
    expect(
      parseSessionEntries(adapter.files.get(path) ?? "").filter((entry) => entry.type === "compaction_usage"),
    ).toHaveLength(1);

    await manager.rewriteMessages([user("kept turn")]);

    const entries = parseSessionEntries(adapter.files.get(path) ?? "");
    expect(entries.filter((entry) => entry.type === "compaction_usage")).toHaveLength(1);
    expect(manager.buildSessionContext().messages).toHaveLength(1);
    expect(sessionTotal(manager).cost?.total ?? 0).toBeCloseTo(before + 0.07, 6);
  });

  it.each(["notifyChange", "refreshInfoIfActive", "installTranscript"] as const)(
    "counts a landed compaction once when %s throws after the record landed (#669)",
    async (failing) => {
    const fail = (where: string) => {
      if (where === failing) throw new Error(`${where} failed after append`);
    };
    const adapter = new MemoryAdapter();
    const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await manager.createSession(DEFAULTS);
    for (const message of largeTranscript()) await manager.appendMessage(message);
    const { streamFn } = scriptedSummaryStream([{ stopReason: "stop", usage: usage(7, 0.07) }]);
    const actions = new AgentSessionActions({
      sessions: {
        get activePath() {
          return manager.getActiveSessionPath();
        },
        get generation() {
          return manager.getActiveSessionGeneration();
        },
        get conversationGeneration() {
          return manager.getConversationGeneration();
        },
        beginConversation: () => manager.beginConversation(),
        appendCompaction: (
          summary: AgentMessage,
          firstKeptIndex: number,
          options?: { expectedPath?: string | null; expectedGeneration?: number },
        ) => manager.appendCompaction(summary, firstKeptIndex, options),
        appendCompactionUsages: (u: readonly Usage[], options?: { expectedPath?: string | null }) =>
          manager.appendCompactionUsages(u, options).then(() => undefined),
        refreshInfoIfActive: () => {
          fail("refreshInfoIfActive");
          return manager.getActiveSessionInfo();
        },
      } as unknown as AgentSessionActionsRuntime,
      activation: {
        currentAgent: null,
        prepareResources: async () => {},
        detachAgent: () => {},
        activate: async () => {},
        installTranscript: () => {
          fail("installTranscript");
          return null;
        },
      },
      notifyChange: () => fail("notifyChange"),
    });
    const runtime = new AgentCompactionRuntime({
      getSettings: () => settings(),
      session: {
        getSessionToken: () => manager.getConversationGeneration(),
        getBinding: () => ({
          expectedPath: manager.getActiveSessionPath(),
          expectedGeneration: manager.getActiveSessionGeneration(),
        }),
        commitCompaction: (messages, firstKeptIndex, binding) => actions.commitCompaction(messages, firstKeptIndex, binding),
        appendCompactionUsages: (u, binding) => actions.appendCompactionUsages(u, binding),
      },
      buildStreamFn: () => streamFn,
      summarize: undefined,
      recordUsage: () => undefined,
      spendCapReason: () => undefined,
    });

    const run = runtime.compactWithResult(largeTranscript(), 128_000, { force: true });
    if (failing === "installTranscript") {
      // The saved record landed but the live transcript could not be replaced
      // (the fake cannot reload): not live, yet still not discarded.
      await expect(run).rejects.toBeInstanceOf(CompactionNotLiveError);
    } else {
      // Saved and live: a listener failure must not report it as not live (that
      // drops the pending prompt) or as discarded (double count).
      await expect(run).resolves.toMatchObject({ status: "compacted" });
    }
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    expect(entries.filter((entry) => entry.type === "compaction_usage")).toHaveLength(0);
    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    // Dropped turn usage (0.15) + the summary call (0.07), counted once.
    expect(sessionTotal(reloaded).cost?.total ?? 0).toBeCloseTo(0.22, 6);
    },
  );

  it("writes all usages of one discarded pass in one serialized read (#669)", async () => {
    let calls = 0;
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const streamFn = ((model: Model<"openai-completions">) => {
      calls += 1;
      const call = calls;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const message = {
          role: "assistant" as const,
          content: call === 1 ? [{ type: "text" as const, text: "First chunk summary." }] : [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: call === 1 ? usage(1_000, 0.001) : usage(2_000, 0.002),
          stopReason: call === 1 ? ("stop" as const) : ("error" as const),
          ...(call === 1 ? {} : { errorMessage: "upstream failed" }),
          timestamp: Date.now(),
        };
        if (call === 2) {
          started();
          await gate;
        }
        stream.push({ type: "start", partial: { ...message, content: [] } });
        if (call === 1) stream.push({ type: "done", reason: "stop", message });
        else stream.push({ type: "error", reason: "error", error: message });
        stream.end(message);
      });
      return stream;
    }) as unknown as StreamFn;
    const { adapter, manager, runtime, path } = await setup({ summarize: null, buildStreamFn: () => streamFn });
    const compaction = runtime.compactWithResult(largeTranscript(), 10_000, { force: true });
    await startedPromise;
    await manager.createSession(DEFAULTS);

    let reads = 0;
    let exists = 0;
    const originalRead = adapter.read.bind(adapter);
    const originalExists = adapter.exists.bind(adapter);
    adapter.read = async (target) => {
      if (target === path) reads += 1;
      return originalRead(target);
    };
    adapter.exists = async (target) => {
      if (target === path) exists += 1;
      return originalExists(target);
    };
    release();
    const result = await compaction;

    expect(result).toMatchObject({ status: "skipped", reason: "summary_failed" });
    // One parse plus one torn-tail check for the whole pass, not one read per billed call.
    expect(reads).toBe(2);
    expect(exists).toBe(1);
    const entries = parseSessionEntries(adapter.files.get(path) ?? "");
    const usages = entries.filter(
      (entry): entry is Extract<typeof entry, { type: "compaction_usage" }> => entry.type === "compaction_usage",
    );
    expect(usages).toHaveLength(2);
    expect(usages[1].parentId).toBe(usages[0].id);
    expect(usages[0].parentId).not.toBeNull();
    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(path);
    expect(sessionTotal(reloaded).cost?.total ?? 0).toBeCloseTo(0.15 + 0.003, 6);
  });

  it("records billed chunks when summarization throws after a billed chunk (#669)", async () => {
    const { streamFn } = scriptedSummaryStream([{ stopReason: "stop", usage: usage(1_000, 0.001) }]);
    let capChecks = 0;
    const { adapter, manager, runtime, path } = await setup({
      summarize: null,
      buildStreamFn: () => streamFn,
      spendCapReason: () => {
        capChecks += 1;
        if (capChecks === 2) throw new Error("cap check exploded");
        return undefined;
      },
    });
    const before = sessionTotal(manager).cost?.total ?? 0;

    await expect(runtime.compactWithResult(largeTranscript(), 10_000, { force: true })).rejects.toThrow(
      "cap check exploded",
    );

    const entries = parseSessionEntries(adapter.files.get(path) ?? "").filter(
      (entry) => entry.type === "compaction_usage",
    );
    expect(entries).toHaveLength(1);
    expect(sessionTotal(manager).cost?.total ?? 0).toBeCloseTo(before + 0.001, 6);
    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(path);
    expect(sessionTotal(reloaded).cost?.total ?? 0).toBeCloseTo(before + 0.001, 6);
  });
});
