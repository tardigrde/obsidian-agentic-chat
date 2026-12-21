import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type AgentCompactionRuntime } from "../../../src/agent/compaction-runtime";
import { isSummaryMessage } from "../../../src/agent/compaction";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { costOf, makeGatewayService, persistedActionAuditEvents, seedOpenRouterWindow, type GatewayServiceOptions } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";

beforeEach(() => seedOpenRouterWindow("test/compaction-model", "test/settings-model"));
afterEach(() => clearPricingCacheForTests());

/** A reply that reports a 110k-token prompt: enough to fill a 128k window with the large prompts below. */
const BIG_USAGE = { prompt_tokens: 110_000, completion_tokens: 100 };
/** Plenty of "ok" replies: each test sends a handful of prompts, and the gateway counts the requests. */
const replies = (usage?: { prompt_tokens: number; completion_tokens: number }) => Array.from({ length: 8 }, () => text("ok", usage ? { usage } : {}));

/**
 * The OpenRouter path with an id absent from the catalog: a synthesized model
 * with the default 128k window, so compaction has a context to fill.
 */
const compactionService = (options: Partial<GatewayServiceOptions> = {}) =>
  makeGatewayService({ provider: "openrouter", turns: replies(), ...options, settings: { openrouterModel: "test/compaction-model", ...options.settings } });

describe("AgentService", () => {
  it("auto-compacts old turns once the context window fills, preserving usage", async () => {
    // The synthesized model has a 128k window. Large prompt bodies push the real
    // transcript estimate over the 80% threshold, while provider usage remains
    // separate so the test still proves dropped usage is preserved.
    const firstPrompt = `first ${"word ".repeat(50_000)}`;
    const secondPrompt = `second ${"word ".repeat(50_000)}`;
    let summarizeCalls = 0;
    const { service, adapter, settings, gateway } = await compactionService({
      turns: replies(BIG_USAGE),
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
    // The third request carried the summary, not the first prompt (what the model was sent).
    expect(JSON.stringify(gateway.chatRequests[2]?.body)).toContain("Summary of earlier turns.");
    expect(JSON.stringify(gateway.chatRequests[2]?.body)).not.toContain("first word");
    // 3 turns × 110_100 totalTokens, with the dropped turn folded into the session total.
    expect(service.getSessionUsage().totalTokens).toBe(330_300);

    // The compacted usage is carried on the summary message, so reloading the
    // session from disk into a fresh service preserves the total and the count.
    const path = service.getSessionInfo()?.path as string;
    const reloaded = await compactionService({ turns: [], sharedGateway: gateway, adapter, settings, summarize: async () => "unused" });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getCompactionCount()).toBe(1);
    expect(reloaded.service.getSessionUsage().totalTokens).toBe(330_300);
  });

  it("counts the summary call's billed cost in the spend ledger and the session total (#627)", async () => {
    // No injected summarizer: the summary goes to the gateway as one billed request.
    const SUMMARY_USAGE = { prompt_tokens: 2_000, completion_tokens: 300 };
    const { service, adapter, settings, gateway } = await compactionService({
      turns: [
        text("ok", { usage: BIG_USAGE }),
        text("ok", { usage: BIG_USAGE }),
        text("Summary of earlier turns.", { usage: SUMMARY_USAGE }),
        text("ok", { usage: BIG_USAGE }),
      ],
      // The priced path: the gateway's `/models` row gives the price (`costOf`).
      provider: "openai-compatible",
      settings: { openaiCompatibleContextWindow: 128_000 },
    });
    settings.spendLedger = { days: {} };

    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    await service.sendPrompt("third"); // the summary request runs before this prompt
    expect(service.getCompactionCount()).toBe(1);
    expect(gateway.chatRequests).toHaveLength(4);

    const expected = 3 * costOf(BIG_USAGE) + costOf(SUMMARY_USAGE);
    const ledger = Object.values(settings.spendLedger.days).reduce((sum, usd) => sum + usd, 0);
    expect(ledger).toBeCloseTo(expected, 6);
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(expected, 6);
    expect(service.getSessionUsage().totalTokens).toBe(3 * 110_100 + 2_300);

    // The summary carries the cost, so a reload keeps it in the session total.
    const path = service.getSessionInfo()?.path as string;
    const reloaded = await compactionService({ provider: "openai-compatible", turns: [], sharedGateway: gateway, adapter, settings, summarize: async () => "unused" });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost?.total).toBeCloseTo(expected, 6);
    expect(reloaded.service.getSessionUsage().totalTokens).toBe(3 * 110_100 + 2_300);
  });

  it("counts a discarded summary call in the conversation total and cap, also after reload (#669)", async () => {
    const SUMMARY_USAGE = { prompt_tokens: 2_000, completion_tokens: 300 };
    const { service, adapter, settings, gateway } = await compactionService({
      turns: [
        text("ok", { usage: BIG_USAGE }),
        text("ok", { usage: BIG_USAGE }),
        text("", { usage: SUMMARY_USAGE }),
        text("ok", { usage: BIG_USAGE }),
      ],
      provider: "openai-compatible",
      settings: { openaiCompatibleContextWindow: 128_000 },
    });
    settings.spendLedger = { days: {} };
    settings.notifications.costCapUsd = 2 * costOf(BIG_USAGE) + costOf(SUMMARY_USAGE) / 2;

    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    const result = await service.compactNow();

    expect(result).toMatchObject({ compacted: false, message: expect.stringContaining("Nothing compacted") });
    expect(gateway.chatRequests).toHaveLength(3);
    const expected = 2 * costOf(BIG_USAGE) + costOf(SUMMARY_USAGE);
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(expected, 6);
    await service.sendPrompt("blocked by cap");
    expect(gateway.chatRequests).toHaveLength(3);
    expect(service.getError()).toMatch(/spend cap/i);

    const path = service.getSessionInfo()?.path as string;
    const reloaded = await compactionService({
      provider: "openai-compatible",
      turns: [],
      sharedGateway: gateway,
      adapter,
      settings,
    });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost?.total).toBeCloseTo(expected, 6);
    await reloaded.service.sendPrompt("blocked after reload");
    expect(gateway.chatRequests).toHaveLength(3);
    expect(reloaded.service.getError()).toMatch(/spend cap/i);
  });

  it("does not run the pending turn when the summary call crosses the spend cap (#627)", async () => {
    const SUMMARY_USAGE = { prompt_tokens: 2_000, completion_tokens: 300 };
    const { service, settings, gateway } = await compactionService({
      turns: [text("ok", { usage: BIG_USAGE }), text("ok", { usage: BIG_USAGE }), text("Summary.", { usage: SUMMARY_USAGE }), text("must not run")],
      provider: "openai-compatible",
      settings: { openaiCompatibleContextWindow: 128_000 },
    });
    // Two turns stay under the cap; the summary call crosses it. The turn-start cap check stops the pending turn.
    settings.notifications.costCapUsd = 2 * costOf(BIG_USAGE) + costOf(SUMMARY_USAGE) / 2;

    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    await service.sendPrompt("third");

    expect(service.getCompactionCount()).toBe(1);
    expect(gateway.chatRequests).toHaveLength(3);
    expect(service.getError()).toMatch(/spend cap/i);
  });

  it("reloads the persisted transcript when compaction cannot replace the live agent", async () => {
    const firstPrompt = `first ${"word ".repeat(50_000)}`;
    const secondPrompt = `second ${"word ".repeat(50_000)}`;
    let summarizeCalls = 0;
    const { service, adapter, gateway } = await compactionService({
      turns: replies(BIG_USAGE),
      summarize: async () => {
        summarizeCalls += 1;
        return "Summary written before the replace failed.";
      },
    });

    await service.sendPrompt(firstPrompt);
    await service.sendPrompt(secondPrompt);
    expect(gateway.chatRequests).toHaveLength(2);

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
    expect(gateway.chatRequests).toHaveLength(3);
    expect(summarizeCalls).toBe(1);
    expect(service.getMessages()[0] && isSummaryMessage(service.getMessages()[0])).toBe(true);

    // The next turn must continue from the persisted, compacted session rather
    // than the stale in-memory transcript or a second summary.
    await service.sendPrompt("fourth");
    expect(gateway.chatRequests).toHaveLength(4);
    expect(service.getCompactionCount()).toBe(1);
    expect(service.getMessages().some((message) => JSON.stringify(message).includes("first"))).toBe(false);
    expect(JSON.stringify(gateway.chatRequests[3]?.body)).not.toContain("first word");
    const path = service.getSessionInfo()?.path as string;
    const persisted = parseSessionEntries(await adapter.read(path));
    expect(persisted.filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(persisted.filter((entry) => entry.type === "message" && isSummaryMessage(entry.message))).toHaveLength(0);
  });

  it("records skipped manual compaction attempts in the session audit log", async () => {
    const { service, adapter } = await compactionService({ turns: [] });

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
    const { service, adapter } = await compactionService({ summarize: async () => "Manual summary." });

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
    const { service } = await compactionService({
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
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, gateway } = await compactionService({
      turns: replies(BIG_USAGE),
      summarize: async () => {
        started();
        await gate;
        return "Late summary.";
      },
    });

    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    expect(gateway.chatRequests).toHaveLength(2);

    const run = service.sendPrompt("third that must not run");
    await startedPromise;
    await service.newSession();
    release();
    await run;

    expect(gateway.chatRequests).toHaveLength(2);
    expect(service.getError()).toMatch(/session changed while preparing this turn/i);
  });

  it("keeps the recovery error and skips the prompt when the live replace fails", async () => {
    const { service, sessionManager, gateway } = await compactionService({
      turns: replies(BIG_USAGE),
      summarize: async () => "Summary that cannot be installed.",
    });

    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    expect(gateway.chatRequests).toHaveLength(2);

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

    expect(gateway.chatRequests).toHaveLength(2);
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
    const { service, adapter } = await compactionService({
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
    const { service, adapter, sessionManager } = await compactionService({ summarize: async () => "Late manual summary." });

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
    const { service, adapter } = await compactionService({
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
