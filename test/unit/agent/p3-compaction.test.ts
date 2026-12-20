import { beforeEach, describe, expect, it } from "vitest";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { App } from "obsidian";
import { createAssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { AgentCompactionRuntime } from "../../../src/agent/compaction-runtime";
import { estimateContextUsage } from "../../../src/agent/compaction";
import { capSummaryForWindow } from "../../../src/agent/compaction-chunks";
import { AgentConversation } from "../../../src/agent/conversation";
import { AgentConversationCompaction } from "../../../src/agent/conversation-compaction";
import { AgentSessionLocalState } from "../../../src/agent/session-local-state";
import { AgentStreamRuntime } from "../../../src/agent/stream-runtime";
import { generateSummaryWithStream } from "../../../src/agent/compaction-summary";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { createReadTool } from "../../../src/tools/vault/read-tools";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { FakeApp } from "../../helpers/fake-vault";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { managerCompactionTarget } from "../../helpers/compaction-target";
import { withFakeClock } from "../../support/fake-clock";
import { makeGatewayService, seedOpenRouterWindow } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";

const DEFAULTS = { provider: "openrouter", modelId: "test/model", thinkingLevel: "off" as const };

beforeEach(() => seedOpenRouterWindow("test/compaction-model"));

function user(value: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text: value }], timestamp: 1 } as AgentMessage;
}

function assistant(value: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: value }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 2,
  } as AgentMessage;
}

function settings(): AgenticChatSettings {
  return { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key", openrouterModel: "test/model" };
}

async function runtimeForTranscript(transcript: AgentMessage[], summarize: ConstructorParameters<typeof AgentCompactionRuntime>[0]["summarize"]) {
  const adapter = new MemoryAdapter();
  const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  await manager.createSession(DEFAULTS);
  for (const message of transcript) await manager.appendMessage(message);
  const runtime = new AgentCompactionRuntime({
    getSettings: settings,
    session: managerCompactionTarget(manager),
    buildStreamFn: () => {
      throw new Error("stream must not be used");
    },
    summarize,
    recordUsage: () => undefined,
    spendCapReason: () => undefined,
  });
  return { adapter, manager, runtime };
}

function largeTranscript(): AgentMessage[] {
  return Array.from({ length: 5 }, (_, index) => [
    user(`turn ${index} ${"word ".repeat(900)}`),
    assistant(`answer ${index} ${"reply ".repeat(900)}`),
  ]).flat();
}

describe("A06-M6: incomplete summary chunks", () => {
  it("stops at the first empty summary chunk instead of paying for more", async () => {
    const transcript = largeTranscript();
    let calls = 0;
    const { adapter, manager, runtime } = await runtimeForTranscript(transcript, async () => {
      calls += 1;
      return calls === 1 ? "" : "Summary covering only later chunks.";
    });
    const path = manager.getActiveSessionPath() as string;
    const before = adapter.files.get(path);

    const result = await runtime.compactWithResult(transcript, 10_000, { force: true });

    expect(calls).toBe(1);
    expect(result).toMatchObject({ status: "skipped", reason: "summary_empty" });
    expect(adapter.files.get(path)).toBe(before);
  });

  it("caps a CJK summary to 10% of the window", () => {
    const capped = capSummaryForWindow("汉".repeat(2_000), 10_000);
    const message = { role: "assistant", content: [{ type: "text", text: capped }], timestamp: 0 } as unknown as AgentMessage;
    expect(capped.length).toBeLessThan(2_000);
    expect(estimateContextUsage([message])).toBeLessThanOrEqual(1_000);
  });

  it("does not report ok for a summary stream stopped at length", async () => {
    const model = { id: "test/model", api: "openai-completions", provider: "openrouter", maxTokens: 0, reasoning: false } as unknown as Model<"openai-completions">;
    const streamFn = (() => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "## Goal\npartial, cut off" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "length" as const,
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "length", message });
        stream.end(message);
      });
      return stream;
    }) as never;

    const result = await generateSummaryWithStream([user("hello ".repeat(20))], model, streamFn, 16_384, "key");

    expect(result.ok).toBe(false);
  });
});

describe("A06-M8: automatic compaction backs off", () => {
  function harness(reason: "summary_failed" | "no_gain" | "throws", during?: () => void) {
    const notices: string[] = [];
    let calls = 0;
    const messages = [user("first ".repeat(3000)), assistant("ok")];
    const compaction = new AgentConversationCompaction({
      getAgent: () => ({ state: { messages, model: { contextWindow: 10_000 }, thinkingLevel: "off" } }) as never,
      getSettings: settings,
      session: { getSessionToken: () => 7, getBinding: () => ({}) as never },
      runtime: {
        compact: async () => null,
        compactWithResult: async () => ({ status: "skipped", reason: "no_plan", message: "" }) as never,
        compactFor: async () => {
          calls += 1;
          during?.();
          if (reason === "throws") throw new Error("Session write failed.");
          return { status: "skipped", reason, message: "Nothing compacted. The summary request failed." } as never;
        },
      },
      audit: { record: async () => undefined },
      getOverheadTokens: () => 0,
      setError: () => undefined,
      notify: (message) => notices.push(message),
    });
    return { compaction, notices, calls: () => calls, messages };
  }

  for (const reason of ["summary_failed", "no_gain"] as const) {
    it(`skips later automatic passes after ${reason} and shows one notice per episode`, async () => {
      const h = harness(reason);

      await h.compaction.runAutomatic();
      await h.compaction.runAutomatic();

      expect(h.calls()).toBe(1);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toMatch(/Auto-compaction/);

      // Growth past the backoff window allows another try and starts a new episode.
      h.messages.push(user("later ".repeat(1000)));
      await h.compaction.runAutomatic();
      expect(h.calls()).toBe(2);
      expect(h.notices).toHaveLength(2);
    });
  }

  it("passes the turn's planned model and thinking level to automatic compaction", async () => {
    const planned = { contextWindow: 10_000, id: "planned/model" };
    let model: unknown;
    let thinkingLevel: unknown;
    const compaction = new AgentConversationCompaction({
      getAgent: () => ({ state: { messages: [user("hello")], model: planned, thinkingLevel: "high" } }) as never,
      getSettings: settings,
      session: { getSessionToken: () => 7, getBinding: () => ({}) as never },
      runtime: {
        compact: async () => null,
        compactWithResult: async () => ({ status: "skipped", reason: "no_plan", message: "" }) as never,
        compactFor: async (_token, _messages, _window, runOptions) => {
          model = runOptions?.model;
          thinkingLevel = runOptions?.thinkingLevel;
          return { status: "skipped", reason: "no_plan", message: "" };
        },
      },
      audit: { record: async () => undefined },
      getOverheadTokens: () => 0,
      setError: () => undefined,
    });

    await compaction.runAutomatic();

    expect(model).toBe(planned);
    expect(thinkingLevel).toBe("high");
  });

  it("RW-2: a Stop during automatic compaction is not a failure: no notice, no backoff", async () => {
    const stop = new AbortController();
    const h = harness("summary_failed", () => stop.abort());

    await h.compaction.runAutomatic(stop.signal);
    expect(h.notices).toEqual([]);

    // No backoff: the next send tries again at once.
    await h.compaction.runAutomatic();
    expect(h.calls()).toBe(2);
  });

  it("backs off after a thrown compaction error too", async () => {
    const h = harness("throws");

    await h.compaction.runAutomatic();
    await h.compaction.runAutomatic();

    expect(h.calls()).toBe(1);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/Auto-compaction failed/);
  });

  it("does not back off or notify when the session changed during the commit", async () => {
    let calls = 0;
    const notices: string[] = [];
    const messages = [user("first ".repeat(3000)), assistant("ok")];
    const compaction = new AgentConversationCompaction({
      getAgent: () => ({ state: { messages, model: { contextWindow: 10_000 }, thinkingLevel: "off" } }) as never,
      getSettings: settings,
      session: { getSessionToken: () => 7, getBinding: () => ({}) as never },
      runtime: {
        compact: async () => null,
        compactWithResult: async () => ({ status: "skipped", reason: "no_plan", message: "" }) as never,
        compactFor: async () => {
          calls += 1;
          throw new Error("Session changed before the compaction could start.");
        },
      },
      audit: { record: async () => undefined },
      getOverheadTokens: () => 0,
      setError: () => undefined,
      notify: (message) => notices.push(message),
    });

    await compaction.runAutomatic();
    await compaction.runAutomatic();

    expect(calls).toBe(2);
    expect(notices).toEqual([]);
  });
});

describe("A06-M15: compaction timeout keeps retries", () => {
  it("retries after a timed-out summary attempt instead of aborting the pass", async () => {
    const transcript = [
      user("first turn ".repeat(300)),
      assistant("first answer ".repeat(300)),
      user("second turn ".repeat(300)),
      assistant("second answer ".repeat(300)),
      user("third turn"),
      assistant("third answer"),
    ];
    const manager = new ObsidianSessionManager(new MemoryAdapter().asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await manager.createSession(DEFAULTS);
    for (const message of transcript) await manager.appendMessage(message);
    let calls = 0;
    const streamSimpleFn = ((model: Model<"openai-completions">, _context: TranscriptContext, options?: SimpleStreamOptions) => {
      calls += 1;
      const attempt = calls;
      const stream = createAssistantMessageEventStream();
      const base = {
        role: "assistant" as const,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(),
      };
      if (attempt === 1) {
        let done = false;
        const fail = () => {
          if (done) return;
          done = true;
          const message = { ...base, content: [], stopReason: "error" as const, errorMessage: "Request timed out" };
          stream.push({ type: "error", reason: "error", error: message } as never);
          stream.end(message);
        };
        // The real SDK aborts its own attempt after timeoutMs; a caller Stop abort still aborts it too.
        const timer = setTimeout(fail, options?.timeoutMs ?? 90_000);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          fail();
        }, { once: true });
      } else {
        const message = { ...base, content: [{ type: "text" as const, text: "Recovered summary." }], stopReason: "stop" as const };
        queueMicrotask(() => {
          stream.push({ type: "start", partial: { ...message, content: [] } });
          stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        });
      }
      return stream;
    }) as never;
    const streams = new AgentStreamRuntime({ getSettings: settings, streamSimpleFn });
    const runtime = new AgentCompactionRuntime({
      getSettings: settings,
      session: managerCompactionTarget(manager),
      buildStreamFn: () => streams.buildStreamFn(),
      recordUsage: () => undefined,
      spendCapReason: () => undefined,
    });

    const { value: result } = await withFakeClock(() => runtime.compactWithResult(transcript, 128_000, { force: true }));

    expect(calls).toBeGreaterThan(1);
    expect(result).toMatchObject({ status: "compacted" });
  });
});

describe("A06-M23: compaction count", () => {
  it("counts a second auto-compaction pass", async () => {
    let summarizeCalls = 0;
    const big = (label: string) => `${label} ${"word ".repeat(50_000)}`;
    const { service } = await makeGatewayService({
      provider: "openrouter",
      turns: Array.from({ length: 8 }, () => text("ok", { usage: { prompt_tokens: 110_000, completion_tokens: 100 } })),
      summarize: async () => {
        summarizeCalls += 1;
        return "Summary of earlier turns.";
      },
      settings: { openrouterModel: "test/compaction-model" },
    });

    await service.sendPrompt(big("first"));
    await service.sendPrompt(big("second"));
    await service.sendPrompt("third");
    expect(summarizeCalls).toBe(1);
    expect(service.getCompactionCount()).toBe(1);

    await service.sendPrompt(big("fourth"));
    await service.sendPrompt("fifth");
    expect(summarizeCalls).toBe(2);
    expect(service.getCompactionCount()).toBe(2);
  });
});

describe("A08-M17: read after compaction", () => {
  it("serves the file again after installTranscript drops the old transcript", async () => {
    const fake = new FakeApp();
    await fake.vault.create("Note.md", "unique-compaction-marker\nsecond line");
    const localState = new AgentSessionLocalState();
    const read = createReadTool(fake as unknown as App, () => false, localState.readMemo);
    const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
      result.content.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("");

    const first = await read.execute("call-1", { path: "Note.md" });
    expect(textOf(first)).toContain("unique-compaction-marker");

    const manager = new ObsidianSessionManager(new MemoryAdapter().asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const conversation = new AgentConversation({
      sessionManager: manager,
      getDefaults: () => ({ provider: "openrouter", modelId: "x/y", thinkingLevel: "off" }),
      buildConfiguration: () => ({}) as never,
      createAgent: () => ({ agent: { abort: () => undefined, state: { messages: [] } } as unknown as Agent, unsubscribe: () => undefined }) as never,
      sessionEvents: { markPersistedMessages: () => undefined },
      sessionState: localState,
      toolCalls: { clearSessionState: () => undefined },
      runtimeResources: { clearSessionState: () => undefined, reload: async () => undefined },
    });
    conversation.installTranscript([{ role: "user", content: [{ type: "text", text: "summary only" }], timestamp: 1 } as AgentMessage]);

    const again = await read.execute("call-2", { path: "Note.md" });
    expect(textOf(again)).toContain("unique-compaction-marker");
    expect(textOf(again)).not.toContain("content is above");
  });
});
