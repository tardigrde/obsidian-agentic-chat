import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { AgentActionAuditRecorder } from "../../../src/agent/action-audit-log";
import { AgentConversationCompaction } from "../../../src/agent/conversation-compaction";
import type { SummarizeFn } from "../../../src/agent/compaction-runtime";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { parseSessionEntries, type SessionEntry } from "../../../src/session/jsonl";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { formatUsd } from "../../../src/utils/format-usd";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";
import { makeGatewayService, costOf } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";

const SUMMARY_USAGE = { prompt_tokens: 2_000, completion_tokens: 100 };

beforeEach(() => clearPricingCacheForTests());
afterEach(() => clearPricingCacheForTests());

async function twoTurns(summarize?: SummarizeFn) {
  return await makeGatewayService({
    turns: [text("First answer."), text("Second answer."), text("## Goal\n- summary", { usage: SUMMARY_USAGE })],
    settings: { openaiCompatibleContextWindow: 128_000 },
    summarize,
  });
}

function texts(messages: readonly AgentMessage[]): string[] {
  return messages.map((message) => JSON.stringify(message));
}

describe("saved compaction cards", () => {
  it("shows the full branch history after /compact and after a reload", async () => {
    const tab = await twoTurns(async () => "Short summary.");
    await tab.service.sendPrompt(`alpha question ${"plan detail ".repeat(60)}`);
    await tab.service.sendPrompt(`bravo question ${"plan detail ".repeat(60)}`);

    const result = await tab.service.compactNow();
    expect(result).toMatchObject({ compacted: true });

    const live = tab.service.getChatTranscript();
    expect(live.messages.some((message) => JSON.stringify(message).includes("alpha question"))).toBe(true);
    expect(live.messages.some((message) => JSON.stringify(message).includes("bravo question"))).toBe(true);
    expect(live.contextStartIndex).toBe(2);
    expect(live.items.some((item) => item.kind === "compaction")).toBe(true);
    // The model context is still the summary plus the kept turn.
    expect(texts(tab.service.getMessages())).not.toContain(expect.stringContaining("alpha question"));

    const path = tab.service.getSessionInfo()?.path as string;
    const reloaded = await makeGatewayService({
      provider: "openai-compatible",
      turns: [],
      sharedGateway: tab.gateway,
      adapter: tab.adapter,
      settings: tab.settings,
    });
    await reloaded.service.loadSession(path);
    const after = reloaded.service.getChatTranscript();
    expect(after.messages.some((message) => JSON.stringify(message).includes("alpha question"))).toBe(true);
    expect(after.contextStartIndex).toBe(2);
    const card = after.items.find((item) => item.kind === "compaction");
    expect(card?.kind === "compaction" && card.result).toContain("Compacted.");
  });

  it("keeps the full history after an automatic compaction and after a reload", async () => {
    const big = (label: string) => `${label} ${"word ".repeat(50_000)}`;
    const tab = await makeGatewayService({
      turns: [text("ok"), text("ok"), text("ok")],
      settings: { openaiCompatibleContextWindow: 128_000 },
      summarize: async () => "Summary of earlier turns.",
    });
    await tab.service.sendPrompt(big("first"));
    await tab.service.sendPrompt(big("second"));
    await tab.service.sendPrompt("third");
    expect(tab.service.getCompactionCount()).toBe(1);

    const live = tab.service.getChatTranscript();
    expect(JSON.stringify(live.messages)).toContain("first word");
    expect(JSON.stringify(live.messages)).toContain("second word");
    expect(live.items.some((item) => item.kind === "compaction")).toBe(true);
    expect(live.contextStartIndex).toBe(2);
    expect(JSON.stringify(tab.service.getMessages())).not.toContain("first word");

    const path = tab.service.getSessionInfo()?.path as string;
    const reloaded = await makeGatewayService({
      provider: "openai-compatible",
      turns: [],
      sharedGateway: tab.gateway,
      adapter: tab.adapter,
      settings: tab.settings,
    });
    await reloaded.service.loadSession(path);
    const after = reloaded.service.getChatTranscript();
    expect(JSON.stringify(after.messages)).toContain("first word");
    const card = after.items.find((item) => item.kind === "compaction");
    expect(card?.kind === "compaction" && card.result).toContain("Compacted.");
  });

  it("saves the no-gain card with sizes and cost, counts the cost, and keeps the card after reload", async () => {
    const tab = await makeGatewayService({
      turns: [
        text("First answer."),
        text("Second answer."),
        text(`## Goal\n- ${"detail ".repeat(1_500)}`, { usage: SUMMARY_USAGE }),
      ],
      settings: { openaiCompatibleContextWindow: 128_000 },
    });
    await tab.service.sendPrompt("alpha question");
    await tab.service.sendPrompt("bravo question");
    const beforeMessages = texts(tab.service.getMessages());
    const costBefore = tab.service.getSessionUsage().cost.total;

    const result = await tab.service.compactNow();

    expect(result).toMatchObject({ compacted: false, reason: "no_gain" });
    const expectedCost = costOf(SUMMARY_USAGE);
    const expectedTotal = costBefore + expectedCost;
    expect(tab.service.getSessionUsage().cost.total).toBeCloseTo(expectedTotal, 6);
    if (result.compacted) throw new Error("no-gain compaction must not commit");
    expect(result.costUsd).toBeCloseTo(expectedCost, 6);
    expect(texts(tab.service.getMessages())).toEqual(beforeMessages);

    const live = tab.service.getChatTranscript();
    const notice = live.items.find((item) => item.kind === "notice");
    expect(notice?.kind === "notice" && notice.reason).toBe("no_gain");
    expect(notice?.kind === "notice" && notice.text).toContain("estimated tokens");
    expect(notice?.kind === "notice" && notice.text).toContain(`Try cost ${formatUsd(expectedCost)}.`);

    const path = tab.service.getSessionInfo()?.path as string;
    const entries = parseSessionEntries(await tab.adapter.read(path));
    const end = entries
      .filter((entry): entry is Extract<SessionEntry, { type: "action_audit" }> => entry.type === "action_audit")
      .map((entry) => entry.event)
      .find((event) => event.category === "compaction" && event.action === "end");
    expect(end).toMatchObject({
      category: "compaction",
      action: "end",
      trigger: "manual",
      status: "skipped",
      reason: "no_gain",
      costUsd: expect.any(Number),
      conversationAfterTokens: expect.any(Number),
    });

    const reloaded = await makeGatewayService({
      provider: "openai-compatible",
      turns: [],
      sharedGateway: tab.gateway,
      adapter: tab.adapter,
      settings: tab.settings,
    });
    await reloaded.service.loadSession(path);
    const after = reloaded.service.getChatTranscript();
    const saved = after.items.find((item) => item.kind === "notice");
    expect(saved?.kind === "notice" && saved.text).toContain(`Try cost ${formatUsd(expectedCost)}.`);
    expect(reloaded.service.getSessionUsage().cost.total).toBeCloseTo(expectedTotal, 6);
  });

  it("stops a manual /compact with Stop, leaves the model context unchanged, saves the card, and allows a retry", async () => {
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    let pass = 0;
    const tab = await makeGatewayService({
      turns: [text("First answer."), text("Second answer.")],
      settings: { openaiCompatibleContextWindow: 128_000 },
      summarize: async (_messages, signal) => {
        pass += 1;
        if (pass === 1) {
          started();
          return await new Promise<string>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return "Short summary.";
      },
    });
    await tab.service.sendPrompt(`alpha question ${"plan detail ".repeat(60)}`);
    await tab.service.sendPrompt(`bravo question ${"plan detail ".repeat(60)}`);
    const modelBefore = texts(tab.service.getMessages());

    const running = tab.service.compactNow();
    await waiting;
    expect(tab.service.isTurnInFlight()).toBe(true);
    tab.service.abort();
    const stopped = await running;

    expect(stopped).toMatchObject({ compacted: false, reason: "aborted", costUsd: 0 });
    expect(tab.service.isTurnInFlight()).toBe(false);
    expect(texts(tab.service.getMessages())).toEqual(modelBefore);
    const live = tab.service.getChatTranscript();
    const notice = live.items.find((item) => item.kind === "notice");
    expect(notice?.kind === "notice" && notice.text).toBe("Compaction stopped. Nothing changed. Cost $0.00.");

    const path = tab.service.getSessionInfo()?.path as string;
    const reloaded = await makeGatewayService({
      provider: "openai-compatible",
      turns: [],
      sharedGateway: tab.gateway,
      adapter: tab.adapter,
      settings: tab.settings,
    });
    await reloaded.service.loadSession(path);
    const saved = reloaded.service.getChatTranscript().items.find((item) => item.kind === "notice");
    expect(saved?.kind === "notice" && saved.text).toBe("Compaction stopped. Nothing changed. Cost $0.00.");

    await tab.service.compactNow();
    expect(tab.service.getCompactionCount()).toBe(1);
  });
});

describe("automatic compaction saved audit", () => {
  function user(text: string, timestamp = 1): AgentMessage {
    return { role: "user", content: [{ type: "text", text }], timestamp } as AgentMessage;
  }

  async function harness(result: Record<string, unknown>, options: { swapDuringPass?: boolean } = {}) {
    const adapter = new MemoryAdapter();
    const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await manager.createSession({ provider: "openrouter", modelId: "x/y", thinkingLevel: "off" });
    await manager.appendMessage(user("first ".repeat(200)));
    await manager.appendMessage(user("second"));
    const audit = new AgentActionAuditRecorder({ sessionManager: manager, getContext: () => ({}) });
    const messages = [user("first ".repeat(200)), user("second")];
    let notifyCalls = 0;
    let sessionToken = 1;
    const compaction = new AgentConversationCompaction({
      getAgent: () => ({ state: { messages, model: { contextWindow: 1000 }, thinkingLevel: "off" } }) as unknown as Agent,
      getSettings: () => DEFAULT_SETTINGS,
      session: { getSessionToken: () => sessionToken, getBinding: () => ({ expectedPath: info.path, expectedGeneration: 1 }) },
      runtime: {
        compact: async () => null,
        compactWithResult: async () => result as never,
        compactFor: async () => {
          // The user switched conversations while the summary ran.
          if (options.swapDuringPass) sessionToken = 2;
          return result as never;
        },
      },
      audit,
      getOverheadTokens: () => 0,
      setError: () => {},
      notifyChange: () => {
        notifyCalls += 1;
      },
    });
    await compaction.runAutomatic();
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    return { manager, entries, notifyCalls: () => notifyCalls };
  }

  it("saves a no-gain automatic pass so its card survives a reload", async () => {
    const { manager, entries, notifyCalls } = await harness({
      status: "skipped",
      reason: "no_gain",
      message: "Nothing compacted. The summary is not smaller.",
      costUsd: 0.01,
      beforeTokens: 900,
      afterTokens: 950,
    });
    const end = entries
      .filter((entry): entry is Extract<SessionEntry, { type: "action_audit" }> => entry.type === "action_audit")
      .map((entry) => entry.event)
      .find((event) => event.category === "compaction" && event.action === "end");
    expect(end).toMatchObject({
      category: "compaction",
      action: "end",
      trigger: "auto",
      status: "skipped",
      reason: "no_gain",
      costUsd: 0.01,
      conversationAfterTokens: 950,
    });
    expect(notifyCalls()).toBeGreaterThan(0);
    const notice = manager.transcriptView.chatTranscript().items.find((item) => item.kind === "notice");
    expect(notice?.kind === "notice" && notice.text).toContain("Try cost $0.01.");
  });

  it("saves no card when the session changed while the pass ran", async () => {
    const { entries, notifyCalls } = await harness(
      { status: "skipped", reason: "no_gain", message: "Nothing compacted.", costUsd: 0.01 },
      { swapDuringPass: true },
    );
    const ends = entries.filter(
      (entry) => entry.type === "action_audit" && entry.event.category === "compaction" && entry.event.action === "end",
    );
    expect(ends).toEqual([]);
    expect(notifyCalls()).toBe(0);
  });

  it("saves failed and empty automatic passes", async () => {
    for (const reason of ["summary_failed", "summary_empty"] as const) {
      const { manager, entries } = await harness({
        status: "skipped",
        reason,
        message: "Nothing compacted. Summary request failed: upstream error",
        costUsd: 0.02,
      });
      const end = entries
        .filter((entry): entry is Extract<SessionEntry, { type: "action_audit" }> => entry.type === "action_audit")
        .map((entry) => entry.event)
        .find((event) => event.category === "compaction" && event.action === "end");
      expect(end).toMatchObject({ trigger: "auto", status: "skipped", reason, costUsd: 0.02 });
      const notice = manager.transcriptView.chatTranscript().items.find((item) => item.kind === "notice");
      expect(notice?.kind === "notice" && notice.reason).toBe(reason);
    }
  });
});
