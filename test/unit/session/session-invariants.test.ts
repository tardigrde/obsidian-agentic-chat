import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  buildSessionContext,
  getLastLeafId,
  parseSessionEntries,
  type MessageSessionEntry,
  type SessionEntry,
} from "../../../src/session/jsonl";
import { emptyUsage } from "../../../src/agent/usage";
import { sumSessionUsage } from "../../../src/agent/session-usage";
import { buildSummaryMessage } from "../../../src/agent/compaction";
import { ObsidianSessionManager, SessionWriteRegistry, type SessionDefaults } from "../../../src/session/session-manager";
import { replayTextTurn, replayToolCallTurn } from "../../../src/agent/replay-stream";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { runAgentReplay } from "../../helpers/agent-replay";

const DEFAULTS: SessionDefaults = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" };

describe("session/event-log invariants", () => {
  it("preserves order, custom name, model state, and appendability across rewrite and reload", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);

    await manager.appendMessage(userMessage("first"));
    await manager.appendMessage(assistantMessage("first reply", 3));
    await manager.appendMessage(userMessage("second"));
    await manager.renameSession(info.path, "Important chat");
    await manager.appendModelChange("openrouter", "changed/model");
    await manager.appendThinkingLevelChange("high");

    await manager.rewriteMessages([userMessage("first"), assistantMessage("first reply", 3)]);
    await manager.appendMessage(userMessage("fresh after rewrite"));

    const entries = assertSessionFile(adapter.files.get(info.path) ?? "", [
      "first",
      "first reply",
      "fresh after rewrite",
    ]);
    expect(manager.getActiveSessionInfo()).toMatchObject({
      path: info.path,
      name: "Important chat",
      messageCount: 3,
      firstMessage: "first",
    });
    expect(buildSessionContext(entries).model).toEqual({ provider: "openrouter", modelId: "changed/model" });
    expect(buildSessionContext(entries).thinkingLevel).toBe("high");

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    expect(reloaded.getActiveSessionInfo()).toMatchObject({ name: "Important chat", messageCount: 3 });
    expect(reloaded.buildSessionContext().messages.map(messageText)).toEqual([
      "first",
      "first reply",
      "fresh after rewrite",
    ]);
  });

  it("recovers from a corrupt trailing JSONL line without losing the valid transcript", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("before corrupt line"));
    await manager.appendMessage(assistantMessage("still valid", 2));
    await adapter.append(info.path, "{ not valid json");

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);

    expect(reloaded.buildSessionContext().messages.map(messageText)).toEqual(["before corrupt line", "still valid"]);
    expect(reloaded.getActiveSessionInfo().messageCount).toBe(2);
    assertSessionFile(adapter.files.get(info.path) ?? "", ["before corrupt line", "still valid"]);
  });

  it("loads a BOM-prefixed session file", async () => {
    const { adapter } = makeManager();
    const header = { type: "session", version: 1, id: "h", timestamp: "2026-01-01T00:00:00.000Z", cwd: "vault:test" };
    const one = { type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("one") };
    adapter.files.set("sessions/bom.jsonl", "\uFEFF" + [header, one].map((line) => JSON.stringify(line)).join("\n") + "\n");

    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.loadSession("sessions/bom.jsonl");
    expect(info.id).toBe("h");
    expect(sm.buildSessionContext().messages.map(messageText)).toEqual(["one"]);
  });

  it("loads a session whose message timestamp is not finite", async () => {
    const { adapter } = makeManager();
    const header = JSON.stringify({ type: "session", version: 1, id: "h", timestamp: "2026-01-01T00:00:00.000Z", cwd: "vault:test" });
    const message =
      '{"type":"message","id":"m1","parentId":null,"timestamp":"t","message":{"role":"user","content":[{"type":"text","text":"one"}],"timestamp":1e999}}';
    adapter.files.set("sessions/inf.jsonl", `${header}\n${message}\n`);

    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.loadSession("sessions/inf.jsonl");
    expect(info.messageCount).toBe(1);
    expect(sm.buildSessionContext().messages.map(messageText)).toEqual(["one"]);
  });

  it("an append after a torn tail without a newline survives a reload", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("before"));
    // The process died mid-append: a partial JSON fragment, no trailing newline.
    await adapter.append(info.path, "{torn-partial");

    const restarted = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await restarted.loadSession(info.path);
    await restarted.appendMessage(userMessage("after"));

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    expect(reloaded.buildSessionContext().messages.map(messageText)).toEqual(["before", "after"]);
  });

  it("an append after a torn tail survives when the tail cannot be read", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("before"));
    await adapter.append(info.path, "{torn-partial");
    const restarted = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await restarted.loadSession(info.path);
    // A failed append leaves the tail unknown, and the read that would check it fails too.
    const append = vi.spyOn(adapter, "append").mockRejectedValueOnce(new Error("locked"));
    await expect(restarted.appendMessage(userMessage("lost"))).rejects.toThrow("locked");
    append.mockRestore();
    const read = vi.spyOn(adapter, "read").mockRejectedValueOnce(new Error("locked"));
    await restarted.appendMessage(userMessage("after"));
    read.mockRestore();

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    expect(reloaded.buildSessionContext().messages.map(messageText)).toEqual(["before", "after"]);
  });

  it("a session rename after a torn tail survives a reload", async () => {
    const { manager, adapter } = makeManager();
    const first = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("before"));
    await manager.createSession(DEFAULTS); // first is no longer active
    await adapter.append(first.path, "{torn-partial");

    await manager.renameSession(first.path, "Renamed");

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(first.path);
    expect(reloaded.getActiveSessionInfo().name).toBe("Renamed");
    expect(reloaded.buildSessionContext().messages.map(messageText)).toEqual(["before"]);
  });

  it("a compaction append after a torn tail survives a reload", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("one"));
    await manager.appendMessage(userMessage("two"));
    await adapter.append(info.path, "{torn-partial");

    const restarted = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await restarted.loadSession(info.path);
    await restarted.appendCompaction(userMessage("SUM"), 1);

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    expect(reloaded.buildSessionContext().messages.map(messageText)).toEqual(["SUM", "two"]);
  });

  it("appends compaction records and rebuilds the same context across reload and several compactions", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);
    for (const text of ["one", "two", "three", "four", "five", "six"]) {
      await manager.appendMessage(userMessage(text));
    }

    await manager.appendCompaction(userMessage("summary one"), 3);
    expect(manager.buildSessionContext().messages.map(messageText)).toEqual([
      "summary one",
      "four",
      "five",
      "six",
    ]);
    await manager.appendMessage(userMessage("seven"));
    await manager.appendCompaction(userMessage("summary two"), 1);
    expect(manager.buildSessionContext().messages.map(messageText)).toEqual([
      "summary two",
      "four",
      "five",
      "six",
      "seven",
    ]);

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    expect(reloaded.buildSessionContext().messages.map(messageText)).toEqual([
      "summary two",
      "four",
      "five",
      "six",
      "seven",
    ]);
    expect(reloaded.getActiveSessionInfo().messageCount).toBe(7);
    // Every original message line is still on disk; no rewrite dropped them.
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    const messageTexts = entries
      .filter((entry): entry is MessageSessionEntry => entry.type === "message")
      .map((entry) => messageText(entry.message));
    expect(messageTexts).toEqual(["one", "two", "three", "four", "five", "six", "seven"]);
    expect(entries.filter((entry) => entry.type === "compaction")).toHaveLength(2);
  });

  it("loads a compacted session in another tab and appends through the same view", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);
    for (const text of ["one", "two", "three", "four"]) await manager.appendMessage(userMessage(text));
    await manager.appendCompaction(userMessage("summary"), 2);

    const otherTab = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await otherTab.loadSession(info.path);
    expect(otherTab.buildSessionContext().messages.map(messageText)).toEqual(["summary", "three", "four"]);
    await otherTab.appendMessage(userMessage("five"));

    const firstTab = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await firstTab.loadSession(info.path);
    expect(firstTab.buildSessionContext().messages.map(messageText)).toEqual(["summary", "three", "four", "five"]);
  });

  it("rewinds after a compaction without deleting the history before it", async () => {
    const { manager, adapter } = makeManager();
    const info = await manager.createSession(DEFAULTS);
    for (const text of ["one", "two", "three", "four", "five", "six"]) {
      await manager.appendMessage(userMessage(text));
    }
    const summary = buildSummaryMessage("summary one", 1);
    await manager.appendCompaction(summary, 3);

    await manager.rewriteMessages([summary, userMessage("four")]);

    const rewritten = manager.buildSessionContext().messages.map(messageText);
    expect(rewritten[0]).toContain("summary one");
    expect(rewritten.slice(1)).toEqual(["four"]);
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    const messageTexts = entries
      .filter((entry): entry is MessageSessionEntry => entry.type === "message")
      .map((entry) => messageText(entry.message));
    // The pre-compaction history stays in the file, and the kept suffix is
    // still there; the rewrite only appends the new compaction boundary.
    expect(messageTexts).toEqual(["one", "two", "three", "four", "five", "six", "four"]);
    const compactions = entries.filter((entry) => entry.type === "compaction");
    expect(compactions).toHaveLength(2);

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    const reloadedTexts = reloaded.buildSessionContext().messages.map(messageText);
    expect(reloadedTexts[0]).toContain("summary one");
    expect(reloadedTexts.slice(1)).toEqual(["four"]);
  });

  it("deletes the active session without damaging another session, then continues from the remaining session", async () => {
    const { manager, adapter } = makeManager();
    const first = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("keep me"));
    const second = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("delete me"));

    await manager.deleteSession(second.path);

    expect(manager.hasActiveSession()).toBe(false);
    expect(adapter.files.has(second.path)).toBe(false);
    expect(adapter.files.has(first.path)).toBe(true);

    const continued = await manager.continueRecentSession(DEFAULTS);
    expect(continued.path).toBe(first.path);
    expect(manager.buildSessionContext().messages.map(messageText)).toEqual(["keep me"]);
    assertSessionFile(adapter.files.get(first.path) ?? "", ["keep me"]);
  });

  it("does not append a slow entry to the new session after a swap", async () => {
    const { manager, adapter } = makeManager();
    const first = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("first session message"));
    const second = await manager.createSession(DEFAULTS);
    await manager.loadSession(first.path);

    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalAppend = adapter.append.bind(adapter);
    adapter.append = async (path, data) => {
      started();
      await gate;
      return originalAppend(path, data);
    };

    const pending = manager.appendMessage(userMessage("slow entry"));
    await startedPromise;
    await manager.loadSession(second.path);
    release();
    await pending;

    expect(adapter.files.get(first.path)).toContain("slow entry");
    expect(adapter.files.get(second.path)).not.toContain("slow entry");
    expect(manager.buildSessionContext().messages).toEqual([]);

    await manager.appendMessage(userMessage("second session message"));
    expect(adapter.files.get(second.path)).toContain("second session message");
    expect(adapter.files.get(second.path)).not.toContain("slow entry");
    expect(manager.buildSessionContext().messages.map(messageText)).toEqual(["second session message"]);
  });

  it("rejects a rewrite bound to a session that changed during the write", async () => {
    const { manager, adapter } = makeManager();
    const first = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("first session message"));
    const second = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("second session message"));
    await manager.loadSession(first.path);
    const generation = (
      manager as unknown as { getActiveSessionGeneration(): number }
    ).getActiveSessionGeneration();
    const secondBefore = adapter.files.get(second.path);

    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalWrite = adapter.write.bind(adapter);
    adapter.write = async (path, data) => {
      started();
      await gate;
      return originalWrite(path, data);
    };

    const pending = manager.rewriteMessages([userMessage("compacted")], {
      expectedPath: first.path,
      expectedGeneration: generation,
    });
    await startedPromise;
    await manager.loadSession(second.path);
    release();

    await expect(pending).rejects.toThrow(/session changed/i);
    expect(adapter.files.get(second.path)).toBe(secondBefore);
    expect(manager.buildSessionContext().messages.map(messageText)).toEqual(["second session message"]);
  });

  it("rejects a load bound to a session that changed during the read", async () => {
    const { manager, adapter } = makeManager();
    const first = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("first session message"));
    const second = await manager.createSession(DEFAULTS);
    await manager.appendMessage(userMessage("second session message"));
    await manager.loadSession(first.path);
    const expectedGeneration = manager.getActiveSessionGeneration();

    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalRead = adapter.read.bind(adapter);
    adapter.read = async (path) => {
      if (path === first.path) {
        started();
        await gate;
      }
      return originalRead(path);
    };

    // Parent has no options on loadSession; cast so the test still runs there.
    const loadBound = manager.loadSession.bind(manager) as (
      path: string,
      options: { expectedPath: string; expectedGeneration: number },
    ) => Promise<unknown>;
    const pending = loadBound(first.path, {
      expectedPath: first.path,
      expectedGeneration,
    });
    await startedPromise;
    await manager.loadSession(second.path);
    release();

    await expect(pending).rejects.toThrow(/session changed/i);
    expect(manager.getActiveSessionPath()).toBe(second.path);
    expect(manager.buildSessionContext().messages.map(messageText)).toEqual(["second session message"]);
  });

  it("reports artifact ids referenced by saved session messages", async () => {
    const { manager } = makeManager();
    await manager.createSession(DEFAULTS);
    await manager.appendMessage({
      role: "toolResult",
      toolName: "fetch_url",
      content: [{ type: "text", text: "Source artifact: [Research](artifact:artifact-text)" }],
      details: { sourceArtifactId: "artifact-details" },
      timestamp: 1,
    } as unknown as AgentMessage);
    await manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Earlier conversation was summarized." }],
      compactionManifest: {
        artifacts: [{ id: "artifact-manifest" }],
      },
      timestamp: 2,
    } as unknown as AgentMessage);

    await expect(manager.listReferencedArtifactIds()).resolves.toEqual(
      new Set(["artifact-details", "artifact-manifest", "artifact-text"]),
    );
  });

  it("persists replayed tool-result turns exactly once and preserves assistant usage on reload", async () => {
    const replay = await runAgentReplay({
      prompt: "Create note.md",
      settings: { mode: "safe", approval: { perTool: { write: "deny" } } },
      turns: [
        replayToolCallTurn("call-1", "write", { path: "note.md", content: "hi" }, { usage: { totalTokens: 5 } }),
        replayTextTurn("I could not write because it is disabled.", { usage: { input: 2, output: 4, totalTokens: 6 } }),
      ],
    });
    const sessionPath = [...replay.adapter.files.keys()].find((path) => path.endsWith(".jsonl"));
    if (!sessionPath) throw new Error("session file missing");

    const entries = assertSessionFile(replay.adapter.files.get(sessionPath) ?? "", [
      "Create note.md",
      "",
      /Tool write not found/,
      "I could not write because it is disabled.",
    ]);
    const messages = entries.filter((entry): entry is MessageSessionEntry => entry.type === "message");
    expect(messages.map((entry) => entry.message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(messages.filter((entry) => entry.message.role === "toolResult")).toHaveLength(1);

    const serializedMessages = messages.map((entry) => JSON.stringify(entry.message));
    expect(new Set(serializedMessages).size).toBe(serializedMessages.length);

    const reloaded = new ObsidianSessionManager(replay.adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(sessionPath);
    expect(reloaded.buildSessionContext().messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(sumSessionUsage(reloaded.buildSessionContext().messages, emptyUsage()).totalTokens).toBe(11);
  });
});

function makeManager(): { manager: ObsidianSessionManager; adapter: MemoryAdapter } {
  const adapter = new MemoryAdapter();
  return {
    manager: new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry()),
    adapter,
  };
}

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistantMessage(text: string, totalTokens: number): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "openrouter",
    model: "x/y",
    usage: {
      input: totalTokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  };
}

function assertSessionFile(content: string, expectedTexts: Array<string | RegExp>): SessionEntry[] {
  const entries = parseSessionEntries(content);
  expect(entries[0]?.type).toBe("session");

  const nonHeader = entries.filter((entry) => entry.type !== "session");
  const ids = nonHeader.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);

  const seen = new Set<string>();
  for (const entry of nonHeader) {
    if (entry.parentId !== null) expect(seen.has(entry.parentId), `missing parent ${entry.parentId}`).toBe(true);
    seen.add(entry.id);
  }

  expect(getLastLeafId(entries)).toBe(nonHeader.at(-1)?.id ?? null);
  const rebuilt = buildSessionContext(entries);
  expect(rebuilt.messages).toHaveLength(expectedTexts.length);
  for (const [index, expected] of expectedTexts.entries()) {
    const actual = messageText(rebuilt.messages[index]);
    if (typeof expected === "string") expect(actual).toBe(expected);
    else expect(actual).toMatch(expected);
  }
  return entries;
}

function messageText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => {
      return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text";
    })
    .map((block) => block.text)
    .join("");
}
