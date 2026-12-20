import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  buildSessionContext,
  createSessionHeader,
  parseSessionEntries,
  type SessionEntry,
} from "../../../src/session/jsonl";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { preservedPrefix } from "../../../src/session/session-rewrite";
import { sumSessionUsage } from "../../../src/agent/session-usage";
import { agentSessionUsage } from "../../../src/agent/service-readouts";
import { subagentReportMessage } from "../../../src/agent/subagent-reports";
import { emptyUsage } from "../../../src/agent/usage";
import { toolCalls } from "../../../src/agent/message-content";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { Notice } from "obsidian";
import { makeGatewayService } from "../../support/agent-service-harness";

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistantMessage(text: string, costTotal: number): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: 2,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
    },
  } as unknown as AgentMessage;
}

describe("P4 session records", () => {
  it("A03-M11: a prompt-edit rewind keeps billed per-conversation cost", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendMessage(assistantMessage("answer one", 2));
    await sm.appendMessage(userMessage("second"));
    await sm.appendMessage(assistantMessage("answer two", 3));
    expect(sumSessionUsage(sm.buildSessionContext().messages).cost?.total ?? 0).toBe(5);
    await sm.rewriteMessages([userMessage("first"), assistantMessage("answer one", 2)]);
    expect(sumSessionUsage(sm.buildSessionContext().messages).cost?.total ?? 0).toBe(5);
  });

  it("a rewind to zero in a compacted chat counts the summary's usage once", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await sm.createSession(DEFAULTS);
    for (const text of ["one", "two", "three"]) await sm.appendMessage(userMessage(text));
    const summary = {
      ...userMessage("<conversation-summary>short</conversation-summary>"),
      compactedUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 4 } },
    } as unknown as AgentMessage;
    await sm.appendCompaction(summary, 1);
    const billed = (): number => {
      const context = sm.buildSessionContext();
      return (sumSessionUsage(context.messages).cost?.total ?? 0) + (context.carriedUsage?.cost?.total ?? 0);
    };
    expect(billed()).toBe(4);
    await sm.rewriteMessages([]);
    expect(billed()).toBe(4);
  });

  it("SON-4: a corrupt cycle of skipped pending entries does not loop forever", () => {
    const header = createSessionHeader("sid", "vault");
    const pending = (id: string, parentId: string | null, childId: string) => ({
      type: "pending_report" as const,
      id,
      parentId,
      timestamp: "t",
      sessionId: "sid",
      message: userMessage(`<subagent_report id="${childId}" agent="explorer" status="done" call="call-${childId}">\nwaiting\n</subagent_report>`),
    });
    const first = pending("a", "b", "sa-1");
    const second = pending("b", "a", "sa-2");
    const compaction = {
      type: "compaction" as const,
      id: "c",
      parentId: "b",
      timestamp: "t",
      summary: userMessage("<conversation-summary>short</conversation-summary>"),
      firstKeptEntryId: "c",
    };
    const preserved = preservedPrefix([header, first, second, compaction], "c", compaction);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.parentId).toBeNull();
  });

  it("A06-M3: keeps unknown keys on surviving message and metadata entries across a rewrite", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendMessage(userMessage("second"));
    await sm.renameSession(info.path, "Important chat");
    const lines = (adapter.files.get(info.path) ?? "")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.type === "message" && JSON.stringify(entry.message).includes("first")) entry.futureKey = "keep-me";
        if (entry.type === "model_change") entry.futureModelKey = "keep-model";
        if (entry.type === "session_info") entry.futureNameKey = "keep-name";
        if (entry.type === "session") entry.futureHeaderKey = "keep-header";
        return JSON.stringify(entry);
      });
    adapter.files.set(info.path, `${lines.join("\n")}\n`);
    await sm.loadSession(info.path);
    await sm.rewriteMessages([userMessage("first")]);

    const text = adapter.files.get(info.path) ?? "";
    expect(text).toContain("keep-header");
    const byType = Object.fromEntries(
      parseSessionEntries(text).map((e) => [e.type, e as unknown as Record<string, unknown>]),
    );
    expect(byType.message?.futureKey).toBe("keep-me");
    expect(byType.model_change?.futureModelKey).toBe("keep-model");
    expect(byType.session_info?.futureNameKey).toBe("keep-name");
  });

  it("A04-M7: buildSessionContext heals a dangling tool call with a synthetic error result", () => {
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault"),
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "t",
        message: { role: "user", content: [{ type: "text", text: "write it" }], timestamp: 1 } as AgentMessage,
      },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "t",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "A.md", content: "x" } }],
          api: "openai-completions",
          provider: "openrouter",
          model: "m",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: 2,
        } as AgentMessage,
      },
    ];
    const { messages } = buildSessionContext(entries);
    expect(messages.flatMap((m) => toolCalls(m).map((c) => c.id))).toEqual(["call-1"]);
    const results = messages.filter((m) => m.role === "toolResult") as Array<{ toolCallId?: string; isError?: boolean; toolName?: string }>;
    expect(results.map((r) => r.toolCallId)).toContain("call-1");
    const result = results.find((r) => r.toolCallId === "call-1");
    expect(result).toMatchObject({ toolCallId: "call-1", toolName: "write", isError: true });
  });

  it("A03-M13: loadSession shows one notice for N damaged lines and still loads", async () => {
    const tab = await makeGatewayService({ turns: [] });
    const info = await tab.sessionManager.createSession(DEFAULTS);
    await tab.sessionManager.appendMessage(userMessage("kept"));
    const broken = `${tab.adapter.files.get(info.path) ?? ""}{not json\n{"type":"message","id":"bad","parentId":"x","timestamp":"t"}\n`;
    tab.adapter.files.set(info.path, broken);
    const instances = (Notice as unknown as { instances: Array<{ message: string }> }).instances;
    instances.length = 0;
    await tab.service.loadSession(info.path);
    const notices = instances.map((notice) => notice.message).filter((message) => /damaged|skipped/i.test(message));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("2");
    expect(tab.service.getMessages().map((m) => JSON.stringify(m))).toEqual(
      expect.arrayContaining([expect.stringContaining("kept")]),
    );
    await tab.service.dispose();
  });
});


describe("P4 review fixes", () => {
  it("A03-M11: keeps unknown keys on the first kept message when a rewind carries usage", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendMessage(assistantMessage("answer one", 2));
    await sm.appendMessage(assistantMessage("answer two", 3));
    const lines = (adapter.files.get(info.path) ?? "")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.type === "message" && JSON.stringify(entry.message).includes("first")) entry.futureKey = "keep-me";
        return JSON.stringify(entry);
      });
    adapter.files.set(info.path, `${lines.join("\n")}\n`);
    await sm.loadSession(info.path);
    await sm.rewriteMessages([userMessage("first"), assistantMessage("answer one", 2)]);
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    const first = entries.find((entry) => entry.type === "message" && JSON.stringify(entry.message).includes("first"));
    expect((first as unknown as Record<string, unknown>)?.futureKey).toBe("keep-me");
  });

  it("A03-M11/A07-M7: rewinding away a subagent report does not count its persisted spend twice", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("keep me"));
    const report = subagentReportMessage({
      childId: "sa-1",
      agent: "explorer",
      task: "t",
      toolCallId: "call-1",
      details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: "done", usage: { input: 50, output: 5, totalTokens: 55, costUsd: 0.25 } }] },
      text: "done",
    });
    await sm.appendMessage(report as AgentMessage);
    await sm.appendSubagentUsage({ toolCallId: "call-1", childId: "sa-1", usage: { input: 50, output: 5, totalTokens: 55, costUsd: 0.25 } });
    const before = agentSessionUsage({ messages: sm.buildSessionContext().messages, subagentUsage: emptyUsage(), persistedSubagentUsage: sm.subagentUsageEntries() });
    expect(before.cost.total).toBeCloseTo(0.25, 6);
    await sm.rewriteMessages([userMessage("keep me")]);
    const after = agentSessionUsage({ messages: sm.buildSessionContext().messages, subagentUsage: emptyUsage(), persistedSubagentUsage: sm.subagentUsageEntries() });
    expect(after.cost.total).toBeCloseTo(0.25, 6);
    expect(sm.subagentUsageEntries()).toHaveLength(0);
  });
});
