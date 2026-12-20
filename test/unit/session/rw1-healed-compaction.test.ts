import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };

const user = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;

function assistant(content: unknown[], stopReason = "stop"): AgentMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "openrouter",
    model: "m",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: 2,
  } as unknown as AgentMessage;
}

const label = (message: AgentMessage): string => {
  const content = (message as { content?: unknown }).content;
  const first = Array.isArray(content) ? (content[0] as { type?: string; text?: string; name?: string }) : undefined;
  if (message.role === "toolResult") return "result";
  return first?.type === "toolCall" ? `call:${first.name}` : `${message.role}:${first?.text ?? ""}`;
};

describe("RW-1: a healed dangling tool call keeps the compaction cut aligned", () => {
  it("keeps the intended user message after a compaction that follows a heal", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await sm.createSession(DEFAULTS);
    await sm.appendMessage(user("one"));
    await sm.appendMessage(assistant([{ type: "text", text: "a1" }]));
    await sm.appendMessage(user("two"));
    // A crash during the tool: the call is saved, its result never is.
    await sm.appendMessage(assistant([{ type: "toolCall", id: "call-1", name: "write", arguments: {} }], "toolUse"));
    await sm.appendMessage(user("three"));
    await sm.appendMessage(assistant([{ type: "text", text: "a3" }]));

    const live = sm.buildSessionContext().messages;
    expect(live.map(label)).toEqual(["user:one", "assistant:a1", "user:two", "call:write", "result", "user:three", "assistant:a3"]);

    // Keep from "three" (live index 5), as the compaction planner would.
    await sm.appendCompaction(user("<conversation-summary>s</conversation-summary>"), 5);

    expect(sm.buildSessionContext().messages.map(label)).toEqual([
      "user:<conversation-summary>s</conversation-summary>",
      "user:three",
      "assistant:a3",
    ]);
  });

  it("a compaction whose summary cannot be read does not break the next compaction (review note)", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await sm.createSession(DEFAULTS);
    for (const text of ["one", "two", "three"]) {
      await sm.appendMessage(user(text));
      await sm.appendMessage(assistant([{ type: "text", text: `a-${text}` }]));
    }
    // A summary that is not a message (hand-edited or from a broken write).
    await sm.appendCompaction(null as unknown as AgentMessage, 4);
    await sm.appendMessage(user("four"));
    await sm.appendMessage(assistant([{ type: "text", text: "a-four" }]));
    const live = sm.buildSessionContext().messages;
    expect(live.map(label)).toEqual(["user:three", "assistant:a-three", "user:four", "assistant:a-four"]);

    await sm.appendCompaction(user("<conversation-summary>s2</conversation-summary>"), 2);

    expect(sm.buildSessionContext().messages.map(label)).toEqual([
      "user:<conversation-summary>s2</conversation-summary>",
      "user:four",
      "assistant:a-four",
    ]);
  });
});
