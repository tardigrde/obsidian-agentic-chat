import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSummaryMessage, isSummaryMessage } from "../../../src/agent/compaction";
import { sumSessionUsage } from "../../../src/agent/session-usage";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { FakeAdapter } from "../../support/fake-adapter";

/**
 * Property: through any mix of turns, compactions, stopped compactions, rewinds
 * and reloads
 * - the chat history is a plain list: a turn adds, a rewind cuts, a compaction changes nothing (CMD-13);
 * - the model reads the history, or the latest summary that covers no cut message and the history after it;
 * - the billed total never goes down, and a reload gives the same view.
 */

const SEED = 20261222;
const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };

const user = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
const reply = (text: string): AgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    provider: "openrouter",
    model: "x/y",
    stopReason: "stop",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
    timestamp: 2,
  }) as unknown as AgentMessage;

function textOf(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : String(content);
}

const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant("turn" as const) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("compact" as const), keep: fc.nat(5), audit: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("stopped" as const), keep: fc.nat(5) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("skipped" as const) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("rewind" as const), to: fc.nat(12) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("reload" as const) }) },
  // What 1.5.0-rc.1 and older wrote on edit or retry: a session file in this shape must still read right.
  { weight: 2, arbitrary: fc.record({ op: fc.constant("old-rewind" as const), drop: fc.nat(3) }) },
);

describe("session: compaction and rewind keep one history", () => {
  it("holds for any mix of turns, compactions, stops, rewinds and reloads", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 16 }), async (script) => {
        const adapter = new FakeAdapter();
        const data = adapter.asDataAdapter();
        const sm = new ObsidianSessionManager(data, "sessions", "vault:prop", new SessionWriteRegistry());
        const info = await sm.createSession(DEFAULTS);
        const history: string[] = [];
        // How many history messages each live summary covers, oldest first: the exact model of what the model reads.
        let covered: number[] = [];
        // How long the history was when each "skipped" card was saved; an old rewind moves them, so stop counting then.
        let notices: number[] | null = [];
        let serial = 0;
        let billed = 0;
        const view = (manager: ObsidianSessionManager) => {
          // The same call the chat window makes: the live messages share their objects with the entries.
          const transcript = manager.transcriptView.chatTranscript(manager.buildSessionContext().messages);
          const context = manager.buildSessionContext();
          const total = sumSessionUsage(context.messages).totalTokens + (manager.rewoundUsage()?.totalTokens ?? 0);
          return { transcript, context: context.messages, total };
        };
        for (const item of script) {
          const contextBefore = sm.buildSessionContext().messages;
          if (item.op === "turn") {
            serial += 1;
            await sm.appendMessage(user(`q${serial}`));
            await sm.appendMessage(reply(`a${serial}`));
            history.push(`q${serial}`, `a${serial}`);
          } else if (item.op === "compact" || item.op === "stopped") {
            if (contextBefore.length < 2) continue;
            const firstKept = 1 + (item.keep % (contextBefore.length - 1));
            const summarized = contextBefore.slice(0, firstKept);
            serial += 1;
            const keptNow = contextBefore.slice(firstKept).length;
            const summary = buildSummaryMessage(`covers ${history.slice(0, history.length - keptNow).join(",")} #${serial}`, serial, sumSessionUsage(summarized));
            if (item.op === "stopped") {
              const stop = new AbortController();
              stop.abort();
              await expect(sm.appendCompaction(summary, firstKept, { signal: stop.signal })).rejects.toThrow("stopped");
              expect(sm.buildSessionContext().messages).toEqual(contextBefore);
            } else {
              await sm.appendCompaction(summary, firstKept);
              covered.push(history.length - keptNow);
              // The audit write is best effort: a record can have no result line.
              if (item.op === "compact" && item.audit) await sm.appendActionAuditEvent({ category: "compaction", action: "end", trigger: "manual", timestamp: "2026-12-22T10:00:00.000Z", status: "compacted" } as never);
            }
          } else if (item.op === "skipped") {
            await sm.appendActionAuditEvent({ category: "compaction", action: "end", trigger: "manual", timestamp: "2026-12-22T10:00:00.000Z", status: "skipped", reason: "no_gain", overheadTokens: 0 } as never);
            notices?.push(history.length);
          } else if (item.op === "old-rewind") {
            const summarized = contextBefore.filter(isSummaryMessage).length;
            const drop = item.drop % (contextBefore.length - summarized + 1);
            await sm.rewriteMessages(contextBefore.slice(0, contextBefore.length - drop));
            history.length -= drop;
            notices = null;
          } else if (item.op === "rewind") {
            const to = item.to % (history.length + 1);
            await sm.rewriteMessages([], { rewindTo: to });
            history.length = to;
            covered = covered.filter((count) => count <= to);
            notices = notices?.filter((at) => at <= to) ?? null;
          } else {
            await sm.loadSession(info.path);
          }
          const now = view(sm);
          expect(now.transcript.messages.map(textOf)).toEqual(history);
          const summaries = now.context.filter(isSummaryMessage);
          const kept = now.context.filter((message) => !isSummaryMessage(message)).map(textOf);
          const latest = covered.at(-1);
          expect(summaries).toHaveLength(latest === undefined ? 0 : 1);
          if (latest !== undefined) expect(textOf(summaries[0] as AgentMessage)).toContain(`covers ${history.slice(0, latest).join(",")} #`);
          expect(kept).toEqual(history.slice(latest ?? 0));
          expect(now.transcript.contextStartIndex).toBe(latest);
          const cards = now.transcript.items.filter((entry) => entry.kind === "compaction");
          if (summaries.length > 0) expect(cards.length).toBeGreaterThan(0);
          else expect(cards).toHaveLength(0);
          if (notices) expect(now.transcript.items.filter((entry) => entry.kind === "notice")).toHaveLength(notices.length);
          expect(now.total).toBeGreaterThanOrEqual(billed);
          billed = now.total;
          const fresh = new ObsidianSessionManager(data, "sessions", "vault:prop", new SessionWriteRegistry());
          await fresh.loadSession(info.path);
          const reloaded = view(fresh);
          expect(reloaded.transcript.items).toEqual(now.transcript.items);
          expect(reloaded.context).toEqual(now.context);
          expect(reloaded.total).toBe(now.total);
        }
      }),
      { numRuns: 300, seed: SEED },
    );
  });
});
