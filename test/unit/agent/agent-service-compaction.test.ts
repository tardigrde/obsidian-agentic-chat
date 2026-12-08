import { describe, expect, it } from "vitest";
import { type App } from "obsidian";
import { type Model, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import { AgentService } from "../../../src/agent/agent-service";
import { type AgentCompactionRuntime } from "../../../src/agent/compaction-runtime";
import { isSummaryMessage } from "../../../src/agent/compaction";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { cannedStreamFn, persistedActionAuditEvents, makeService, minimalApp } from "../../support/agent-service-harness";

describe("AgentService", () => {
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

});
