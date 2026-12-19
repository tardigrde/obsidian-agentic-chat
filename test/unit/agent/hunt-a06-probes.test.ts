import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { attemptAsync } from "../support/attempt";
import type { Usage } from "@earendil-works/pi-ai";
import {
  AgentCompactionRuntime,
  type AgentCompactionRunResult,
} from "../../../src/agent/compaction-runtime";
import {
  buildSummaryMessage,
  checkCompactionDue,
  estimateContextUsage,
  isSummaryMessage,
} from "../../../src/agent/compaction";
import { compactionCount } from "../../../src/agent/readouts";
import { sentUserText } from "../../../src/agent/prompt-context";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { managerCompactionTarget } from "../../helpers/compaction-target";
import { makeGatewayService, seedOpenRouterWindow } from "../../support/agent-service-harness";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";
import { text } from "../../support/fake-gateway";

const DEFAULTS = { provider: "openrouter", modelId: "test/model", thinkingLevel: "off" as const };

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistant(text: string, usage?: Usage): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    usage: usage ?? {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  } as AgentMessage;
}

function runtimeSettings(): AgenticChatSettings {
  return { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key", openrouterModel: "test/model" };
}

async function runtimeSetup(summarize: ConstructorParameters<typeof AgentCompactionRuntime>[0]["summarize"]) {
  const adapter = new MemoryAdapter();
  const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  const runtime = new AgentCompactionRuntime({
    getSettings: runtimeSettings,
    session: managerCompactionTarget(manager),
    buildStreamFn: () => {
      throw new Error("stream must not be used with an injected summarizer");
    },
    summarize,
    recordUsage: () => undefined,
    spendCapReason: () => undefined,
  });
  return { adapter, manager, runtime };
}

const BIG_USAGE = { prompt_tokens: 110_000, completion_tokens: 100 };
const replies = () => Array.from({ length: 8 }, () => text("ok", { usage: BIG_USAGE }));

beforeEach(() => seedOpenRouterWindow("test/compaction-model", "test/settings-model"));
afterEach(() => clearPricingCacheForTests());

describe("hunt A06 probes", () => {
  it.fails("A06-M25: a rewind after compaction does not resurrect a cleared name/tab label", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(user("first"));
    await sm.appendMessage(user("second"));
    await sm.renameSession(info.path, "Cleared name");
    await sm.appendTabLabel("Plan");
    await sm.appendCompaction(buildSummaryMessage("SUM", 1), 1);
    await sm.renameSession(info.path, "");
    await sm.appendTabLabel("   ");
    expect(sm.getActiveSessionInfo()).toMatchObject({ name: undefined, tabLabel: undefined });

    await sm.rewriteMessages([buildSummaryMessage("SUM", 1), user("second")]);

    expect(sm.getActiveSessionInfo()).toMatchObject({ name: undefined, tabLabel: undefined });
    expect(await sm.loadSession(info.path)).toMatchObject({ name: undefined, tabLabel: undefined });
  });

  it.fails("A06-M16: quoted <conversation-summary> user text is not a compaction summary", () => {
    const quoted = user("Please continue from this:\n\n<conversation-summary>\nGoal: ship it\n</conversation-summary>\n\nThat is the context.");
    expect(isSummaryMessage(quoted)).toBe(false);
    expect(sentUserText([quoted])).toContain("Please continue from this:");
    expect(compactionCount([quoted, buildSummaryMessage("real summary", 1)])).toBe(1);
    // Guard: a real summary keeps the shape buildSummaryMessage produces.
    expect(isSummaryMessage(buildSummaryMessage("real summary", 1))).toBe(true);
  });

  it.fails("A06-M10: compaction is due when the provider-reported usage already crosses the threshold (CJK transcript)", () => {
    const cjk = "你好世界".repeat(8_750); // 35,000 chars, roughly 35,000 true tokens, ~10,000 by chars/3.5
    const messages = [
      user(cjk),
      assistant("好的", {
        input: 34_000,
        output: 1_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 35_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      }),
    ];
    const due = checkCompactionDue(messages, 40_000, { enabled: true, thresholdFraction: 0.8, keepFraction: 0.3 });
    expect(due.reason).toBe("due");
  });

  it.fails("A06-M4: an automatic compaction for session B does not join session A's in-flight pass", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const seen: string[] = [];
    const { manager, runtime } = await runtimeSetup(async (messages) => {
      const own = JSON.stringify(messages).includes("BBBB") ? "B" : "A";
      seen.push(own);
      if (own === "A" && seen.filter((x) => x === "A").length === 1) {
        started();
        await gate;
      }
      return own === "B" ? "B summary." : "A summary.";
    });
    await manager.createSession(DEFAULTS);
    const transcriptA = [user("AAAA" + "a".repeat(20_000)), assistant("a".repeat(20_000)), user("AAAA latest"), assistant("ok")];
    for (const m of transcriptA) await manager.appendMessage(m);
    const bindingA = { expectedPath: manager.getActiveSessionPath(), expectedGeneration: manager.getActiveSessionGeneration() };

    const aPromise = runtime.compactWithResult(transcriptA, 10_000, { force: true, binding: bindingA });
    await startedPromise;

    await manager.createSession(DEFAULTS);
    const transcriptB = [user("BBBB" + "b".repeat(20_000)), assistant("b".repeat(20_000)), user("BBBB latest"), assistant("ok")];
    for (const m of transcriptB) await manager.appendMessage(m);
    const bindingB = { expectedPath: manager.getActiveSessionPath(), expectedGeneration: manager.getActiveSessionGeneration() };
    const bOutcome = attemptAsync(() => runtime.compactWithResult(transcriptB, 10_000, { binding: bindingB }));
    release();
    await expect(aPromise).rejects.toThrow(/session changed/i);
    const settled = await bOutcome;
    expect(settled.error).toBeUndefined();
    const bResult = settled.value as AgentCompactionRunResult;
    expect(JSON.stringify(bResult)).not.toContain("A summary");
    // Either B ran its own pass, or it was honestly told busy/skipped; joining A is the bug.
    expect(bResult.status === "compacted" || bResult.reason === "busy").toBe(true);
    if (bResult.status === "compacted") expect(JSON.stringify(bResult.messages)).toContain("B summary");
  });

  it.fails("A06-M7: no summary chunk exceeds the input budget reserved for prompt plus output", async () => {
    const chunkTokens: number[] = [];
    const { manager, runtime } = await runtimeSetup(async (messages) => {
      chunkTokens.push(estimateContextUsage(messages));
      return "summary.";
    });
    await manager.createSession(DEFAULTS);
    const transcript = [user("x".repeat(100_000)), assistant("ok"), user("latest"), assistant("ok")];
    for (const m of transcript) await manager.appendMessage(m);

    await runtime.compactWithResult(transcript, 32_000, { force: true });

    // summaryInputBudget(32_000) = max(4_000, 32_000 - 16_384 - 8_000) = 7_616 (compaction-runtime.ts).
    expect(chunkTokens.length).toBeGreaterThan(0);
    for (const tokens of chunkTokens) expect(tokens).toBeLessThanOrEqual(7_616);
  });

  it.fails("A06-M13: auto-compaction summarizes with the turn's planned model (the /model override)", async () => {
    const { service, gateway } = await makeGatewayService({
      provider: "openrouter",
      turns: replies(),
      settings: { openrouterModel: "test/settings-model" },
    });
    await service.sendPrompt(`first ${"word ".repeat(50_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(50_000)}`);
    service.setModelOverride("test/override-model");
    await service.sendPrompt("third");

    const models = gateway.chatRequests.map((r) => (r.body as { model?: unknown } | undefined)?.model);
    // Requests: first turn, second turn, summary call, third turn.
    expect(models[3]).toBe("test/override-model");
    expect(models[2]).toBe("test/override-model");
  });

  it("A06-M1: a compaction started before dispose cannot strand a turn sent after reopen", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const first = await makeGatewayService({
      provider: "openrouter",
      turns: replies(),
      settings: { openrouterModel: "test/compaction-model" },
      summarize: async () => {
        started();
        await gate;
        return "Late summary.";
      },
    });
    await first.service.sendPrompt("first request ".repeat(100));
    await first.service.sendPrompt("second request ".repeat(100));
    const path = first.service.getSessionInfo()?.path as string;

    const compaction = first.service.compactNow();
    await startedPromise;
    await first.service.dispose();

    const reopened = await makeGatewayService({
      provider: "openrouter",
      turns: [],
      sharedGateway: first.gateway,
      adapter: first.adapter,
      settings: first.settings,
      summarize: async () => "unused",
    });
    await reopened.service.loadSession(path);
    await reopened.service.sendPrompt("new turn after reopen");
    release();
    await compaction;

    const reloaded = await makeGatewayService({
      provider: "openrouter",
      turns: [],
      sharedGateway: first.gateway,
      adapter: first.adapter,
      settings: first.settings,
      summarize: async () => "unused",
    });
    await reloaded.service.loadSession(path);
    expect(JSON.stringify(reloaded.service.getMessages())).toContain("new turn after reopen");
  });

  it("A06-M1: a /compact start audit that lands after dispose begins skips the pass and its end audit", async () => {
    let summarizeCalls = 0;
    let auditStarted!: () => void;
    let releaseAudit!: () => void;
    let flushEntered!: () => void;
    let releaseFlush!: () => void;
    const auditStartedPromise = new Promise<void>((resolve) => {
      auditStarted = resolve;
    });
    const auditGate = new Promise<void>((resolve) => {
      releaseAudit = resolve;
    });
    const flushEnteredPromise = new Promise<void>((resolve) => {
      flushEntered = resolve;
    });
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    const first = await makeGatewayService({
      provider: "openrouter",
      turns: replies(),
      settings: { openrouterModel: "test/compaction-model" },
      summarize: async () => {
        summarizeCalls += 1;
        return "Late summary.";
      },
    });
    await first.service.sendPrompt("first request ".repeat(100));
    await first.service.sendPrompt("second request ".repeat(100));
    const path = first.service.getSessionInfo()?.path as string;
    // Hold the start audit write and dispose's flush. dispose begins while the
    // audit is pending, then the pass resumes before getAgent() turns null.
    const originalAudit = first.sessionManager.appendActionAuditEvent.bind(first.sessionManager);
    let gatedAudit = false;
    first.sessionManager.appendActionAuditEvent = async (event) => {
      if (!gatedAudit && event.category === "compaction" && event.action === "start") {
        gatedAudit = true;
        auditStarted();
        await auditGate;
      }
      return originalAudit(event);
    };
    const originalFlush = first.sessionManager.flushWrites.bind(first.sessionManager);
    first.sessionManager.flushWrites = async () => {
      flushEntered();
      await flushGate;
      return originalFlush();
    };

    const compaction = first.service.compactNow();
    await auditStartedPromise;
    const disposing = first.service.dispose();
    await flushEnteredPromise;
    releaseAudit();
    const result = await compaction;
    releaseFlush();
    await disposing;

    expect(result).toEqual({
      compacted: false,
      message: "Nothing compacted. The conversation was closed before compaction started.",
    });
    expect(summarizeCalls).toBe(0);
    const entries = parseSessionEntries(first.adapter.files.get(path) ?? "");
    expect(entries.some((entry) => entry.type === "compaction")).toBe(false);
    expect(
      entries.filter(
        (entry) =>
          entry.type === "action_audit" && entry.event.category === "compaction" && entry.event.action === "end",
      ),
    ).toHaveLength(0);
  });
});
