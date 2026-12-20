import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { deriveAutoName } from "../../../src/session/session-title";
import { parseSessionEntries, getSessionPath } from "../../../src/session/jsonl";
import { stoppedChildrenUsage } from "../../../src/agent/agent-problems";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { assemblePrompt } from "../../../src/agent/prompt-context";

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function manager(): { sm: ObsidianSessionManager; adapter: MemoryAdapter } {
  const adapter = new MemoryAdapter();
  const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  return { sm, adapter };
}

function reopen(adapter: MemoryAdapter): ObsidianSessionManager {
  return new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
}

describe("ObsidianSessionManager.renameSession", () => {
  it("renames the active session in memory", async () => {
    const { sm } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("hello"));
    await sm.renameSession(info.path, "Renamed");
    expect(sm.getActiveSessionInfo().name).toBe("Renamed");
  });

  it("renames a non-active session by appending to its file", async () => {
    const { sm } = manager();
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("hello"));
    await sm.createSession(DEFAULTS); // first is no longer active
    await sm.renameSession(first.path, "Old chat");
    const reloaded = await sm.loadSession(first.path);
    expect(reloaded.name).toBe("Old chat");
  });

  it("treats a blank name as cleared", async () => {
    const { sm } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.renameSession(info.path, "   ");
    expect(sm.getActiveSessionInfo().name).toBeUndefined();
  });
});

describe("ObsidianSessionManager.rewriteMessages", () => {
  it("rewinds the transcript and persists the truncated chain", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendMessage(userMessage("second"));
    await sm.appendMessage(userMessage("third"));

    await sm.rewriteMessages([userMessage("first")]);

    const context = sm.buildSessionContext();
    expect(context.messages).toHaveLength(1);
    expect(context.model).toEqual({ provider: "openrouter", modelId: "x/y" });
    expect(sm.getActiveSessionInfo().messageCount).toBe(1);

    // The file on disk reflects the rewrite, not the old longer history.
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    expect(entries.filter((e) => e.type === "message")).toHaveLength(1);
    expect(entries[0]?.type).toBe("session");
  });

  it("preserves a custom session name across a rewrite", async () => {
    const { sm } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendMessage(userMessage("second"));
    await sm.renameSession(info.path, "Important chat");
    await sm.rewriteMessages([userMessage("first")]);
    expect(sm.getActiveSessionInfo().name).toBe("Important chat");
  });

  it("records a stopped child whose dispatch was compacted before the session switch", async () => {
    const { sm } = manager();
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: {} }], timestamp: 1 } as never);
    await sm.appendMessage(userMessage("second"));
    // The live context is [call, healed result, second]: keep from "second" (RW-1).
    await sm.appendCompaction(userMessage("summary"), 2);
    expect(JSON.stringify(sm.buildSessionContext().messages)).not.toContain("call-1");
    await sm.createSession(DEFAULTS);

    const problem = { category: "child_aborted", toolCallId: "call-1", childId: "sa-1", agent: "explorer", usage: { input: 400, output: 100, totalTokens: 500, costUsd: 0.25 } };
    await expect(sm.appendAgentProblemTo(first.path, problem)).resolves.not.toBe("");
  });

  it("records a stopped child in another session's file after a torn tail", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: {} }], timestamp: 1 } as never);
    await sm.createSession(DEFAULTS);
    await adapter.asDataAdapter().append(first.path, "{torn-partial");

    const problem = { category: "child_aborted", toolCallId: "call-1", childId: "sa-1", agent: "explorer", usage: { input: 400, output: 100, totalTokens: 500, costUsd: 0.25 } };
    await sm.appendAgentProblemTo(first.path, problem);
    await sm.loadSession(first.path);
    expect(sm.agentProblems()).toHaveLength(1);
  });

  it("a rewind that drops the dispatch stops counting the stopped child", async () => {
    const { sm } = manager();
    await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendAgentProblem({
      category: "child_aborted",
      toolCallId: "call-1",
      childId: "sa-1",
      agent: "explorer",
      usage: { input: 400, output: 100, totalTokens: 500, costUsd: 0.25 },
    });

    // Rewind to before the dispatch the problem belongs to.
    await sm.rewriteMessages([userMessage("first")]);

    const messages = sm.buildSessionContext().messages;
    const usage = stoppedChildrenUsage(sm.agentProblems(), messages);
    expect(usage.totalTokens).toBe(0);
    expect(usage.cost.total).toBe(0);
  });

  it("a rewind that keeps the dispatch keeps the stopped child's spend", async () => {
    const { sm } = manager();
    await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendAgentProblem({
      category: "child_aborted",
      toolCallId: "call-1",
      childId: "sa-1",
      agent: "explorer",
      usage: { input: 400, output: 100, totalTokens: 500, costUsd: 0.25 },
    });
    const dispatch: AgentMessage[] = [
      userMessage("first"),
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: { agent: "explorer", task: "map" } }],
        stopReason: "toolUse",
      } as unknown as AgentMessage,
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "subagent",
        content: [{ type: "text", text: "Started subagent" }],
        isError: false,
      } as unknown as AgentMessage,
    ];

    await sm.rewriteMessages(dispatch);

    const messages = sm.buildSessionContext().messages;
    expect(sm.agentProblems()).toHaveLength(1);
    const usage = stoppedChildrenUsage(sm.agentProblems(), messages);
    expect(usage.totalTokens).toBe(500);
    expect(usage.cost.total).toBeCloseTo(0.25, 10);
  });

  it("can rewind to an empty transcript", async () => {
    const { sm } = manager();
    await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("only"));
    await sm.rewriteMessages([]);
    expect(sm.buildSessionContext().messages).toHaveLength(0);
    // A subsequent append still chains correctly off the rewritten leaf.
    await sm.appendMessage(userMessage("fresh"));
    const texts = sm.buildSessionContext().messages.map(
      (m) => (m as unknown as { content: [{ text: string }] }).content[0].text,
    );
    expect(texts).toEqual(["fresh"]);
  });

  it("saves, dedupes, delivers, and reloads a waiting subagent report", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    const report = subagentReport("sa-1", "call-1", "child findings");
    await expect(sm.appendPendingReportTo(info.path, report)).resolves.not.toBe("");
    // Same run key: no second entry.
    expect(await sm.appendPendingReportTo(info.path, report)).toBe("");
    expect(sm.pendingReports()).toEqual([report]);

    const reloaded = reopen(adapter);
    await reloaded.loadSession(info.path);
    expect(reloaded.pendingReports()).toEqual([report]);
    expect(JSON.stringify(reloaded.buildSessionContext().messages)).not.toContain("child findings");

    await sm.markPendingReportDelivered(report);
    expect(sm.pendingReports()).toEqual([]);
    expect(parseSessionEntries(adapter.files.get(info.path) ?? "").some((entry) => entry.type === "pending_report_done")).toBe(true);
    const after = reopen(adapter);
    await after.loadSession(info.path);
    expect(after.pendingReports()).toEqual([]);
  });

  it("ignores a waiting report bound to a different session id", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    const report = subagentReport("sa-1", "call-1", "findings");
    await sm.appendPendingReportTo(info.path, report);
    const content = (adapter.files.get(info.path) ?? "").replace(/"sessionId":"[^"]+"/, '"sessionId":"other-session"');
    adapter.files.set(info.path, content);
    const other = reopen(adapter);
    await other.loadSession(info.path);
    expect(other.pendingReports()).toEqual([]);
  });

  it("closes a waiting report in its own file after the session swap", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    const report = subagentReport("sa-1", "call-1", "waits");
    await sm.appendPendingReportTo(first.path, report);
    const second = await sm.createSession(DEFAULTS);
    await sm.markPendingReportDelivered(report, first.path);
    expect(parseSessionEntries(adapter.files.get(first.path) ?? "").some((entry) => entry.type === "pending_report_done")).toBe(true);
    expect(parseSessionEntries(adapter.files.get(second.path) ?? "").some((entry) => entry.type === "pending_report_done")).toBe(false);
    const reloaded = reopen(adapter);
    await reloaded.loadSession(first.path);
    expect(reloaded.pendingReports()).toEqual([]);
  });

  it("does not restore a delivered report after compaction folds it without a done marker", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("dispatch"));
    const report = subagentReport("sa-1", "call-1", "findings");
    await sm.appendPendingReportTo(info.path, report);
    await sm.appendMessage(report);
    await sm.appendMessage(userMessage("later"));
    await sm.appendCompaction(userMessage("<conversation-summary>folded</conversation-summary>"), 2);
    expect(sm.pendingReports()).toEqual([]);
    const reloaded = reopen(adapter);
    await reloaded.loadSession(info.path);
    expect(reloaded.pendingReports()).toEqual([]);
  });

  it("a rewind after compaction keeps old history reachable across a skipped waiting report", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("before report"));
    const report = subagentReport("sa-1", "call-1", "findings");
    await sm.appendPendingReportTo(info.path, report);
    await sm.appendMessage(report);
    await sm.markPendingReportDelivered(report);
    const summary = userMessage("<conversation-summary>short</conversation-summary>");
    await sm.appendCompaction(summary, 1);
    await sm.rewriteMessages([summary, report]);
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    const leaf = entries.at(-1)?.id ?? null;
    expect(
      getSessionPath(entries, leaf).some(
        (entry) => entry.type === "message" && JSON.stringify(entry.message).includes("before report"),
      ),
    ).toBe(true);
    for (const entry of entries) {
      if (entry.type === "session" || entry.parentId === null) continue;
      expect(entries.some((other) => other.type !== "session" && other.id === entry.parentId)).toBe(true);
    }
  });

  it("a rewind after compaction keeps a waiting report whose dispatch survives in the preserved prefix", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    const dispatch: AgentMessage[] = [
      userMessage("map the vault"),
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: { agent: "explorer", task: "map" } }],
        stopReason: "toolUse",
      } as unknown as AgentMessage,
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "subagent",
        content: [{ type: "text", text: "Started subagent sa-1" }],
        isError: false,
      } as unknown as AgentMessage,
    ];
    for (const message of dispatch) await sm.appendMessage(message);
    const report = subagentReport("sa-1", "call-1", "kept findings");
    await sm.appendPendingReportTo(info.path, report);
    await sm.appendMessage(userMessage("later"));
    const summary = userMessage("<conversation-summary>short</conversation-summary>");
    await sm.appendCompaction(summary, 1);
    await sm.rewriteMessages([summary, userMessage("latest")]);

    expect(sm.pendingReports().map((message) => JSON.stringify(message))).toEqual([
      expect.stringContaining("kept findings"),
    ]);
    expect(adapter.files.get(info.path) ?? "").toContain('"pending_report"');
  });

  it("a rewind keeps a waiting report whose dispatch stays and drops one whose dispatch goes", async () => {
    const { sm } = manager();
    await sm.createSession(DEFAULTS);
    const dispatch: AgentMessage[] = [
      userMessage("map the vault"),
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: { agent: "explorer", task: "map" } }],
        stopReason: "toolUse",
      } as unknown as AgentMessage,
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "subagent",
        content: [{ type: "text", text: "Started subagent sa-1" }],
        isError: false,
      } as unknown as AgentMessage,
    ];
    for (const message of dispatch) await sm.appendMessage(message);
    const kept = subagentReport("sa-1", "call-1", "kept findings");
    const dropped = subagentReport("sa-2", "call-2", "dropped findings");
    await sm.appendPendingReportTo(sm.getActiveSessionInfo().path, kept);
    await sm.appendPendingReportTo(sm.getActiveSessionInfo().path, dropped);

    // Keep the dispatch: the sa-1 report stays; sa-2 had no dispatch in the transcript and stays logically pending? It still belongs to the old branch.
    await sm.rewriteMessages(dispatch);
    expect(sm.pendingReports().map((message) => JSON.stringify(message))).toEqual([expect.stringContaining("kept findings")]);

    // Drop the dispatch: the waiting report goes with the turn it belonged to.
    await sm.rewriteMessages([dispatch[0]]);
    expect(sm.pendingReports()).toEqual([]);
  });
});

function subagentReport(childId: string, toolCallId: string, text: string): AgentMessage {
  return userMessage(
    `<subagent_report id="${childId}" agent="explorer" status="done" call="${toolCallId}">\n${text}\n</subagent_report>`,
  );
}

describe("session format version", () => {
  it("lists a newer session but refuses to load it, leaving the file untouched", async () => {
    const { sm, adapter } = manager();
    const content = [
      JSON.stringify({
        type: "session",
        version: 2,
        id: "future",
        timestamp: "2026-06-13T00:00:00.000Z",
        cwd: "vault:test",
      }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("from the future") }),
    ].join("\n") + "\n";
    await adapter.mkdir("sessions");
    await adapter.write("sessions/future.jsonl", content);

    const listed = await sm.listSessions();
    expect(listed.map((info) => info.path)).toContain("sessions/future.jsonl");
    await expect(sm.loadSession("sessions/future.jsonl")).rejects.toThrow(/newer version/i);
    expect(adapter.files.get("sessions/future.jsonl")).toBe(content);
  });
});

describe("legacy session compatibility", () => {
  it("loads a session that still contains a plan_tracker entry", async () => {
    const { sm, adapter } = manager();
    const content = [
      JSON.stringify({
        type: "session",
        version: 1,
        id: "legacy",
        timestamp: "2026-06-13T00:00:00.000Z",
        cwd: "vault:test",
      }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("hello") }),
      JSON.stringify({
        type: "plan_tracker",
        id: "p1",
        parentId: "m1",
        timestamp: "2026-06-26T12:00:00.000Z",
        state: {
          version: 1,
          title: "Goal",
          updatedAt: "2026-06-26T12:00:00.000Z",
          items: [{ id: "1", title: "Checkpoint", status: "done", testStatus: "passed", updatedAt: "2026-06-26T12:00:00.000Z" }],
        },
      }),
      JSON.stringify({ type: "message", id: "m2", parentId: "p1", timestamp: "t", message: userMessage("after") }),
    ].join("\n");
    adapter.files.set("sessions/legacy-plan.jsonl", `${content}\n`);

    const info = await sm.loadSession("sessions/legacy-plan.jsonl");

    expect(info.messageCount).toBe(2);
    const texts = sm.buildSessionContext().messages.map(
      (m) => (m as unknown as { content: [{ text: string }] }).content[0].text,
    );
    expect(texts).toEqual(["hello", "after"]);
  });
});

describe("session fault recovery", () => {
  it("keeps the active session when a load hits ENOENT", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("keep me"));
    const second = await sm.createSession(DEFAULTS);
    await sm.loadSession(first.path);

    const enoent = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    adapter.failNextRead(second.path, enoent);

    await expect(sm.loadSession(second.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(sm.getActiveSessionInfo()?.path).toBe(first.path);
    expect(sm.getActiveSessionInfo()?.messageCount).toBe(1);
  });

  it("reports a failed append without changing the transcript", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("before"));

    adapter.failNextAppend(info.path, new Error("disk full"));
    await expect(sm.appendMessage(userMessage("lost"))).rejects.toThrow("disk full");

    expect(adapter.files.get(info.path)).toContain("before");
    expect(adapter.files.get(info.path)).not.toContain("lost");
    expect(sm.getActiveSessionInfo()?.messageCount).toBe(1);

    const reloaded = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    await reloaded.loadSession(info.path);
    expect(reloaded.getActiveSessionInfo()?.messageCount).toBe(1);
  });
});

describe("deriveAutoName", () => {
  it("titles a short prompt", () => {
    expect(deriveAutoName("hi")).toBe("Hi");
  });

  it("collapses whitespace and trims to a handful of words", () => {
    const name = deriveAutoName("  summarize   the    quarterly report for the leadership team next week  ");
    expect(name).toBe("Summarize the quarterly report for the leadership team");
  });

  it("names a skill run by the skill and the user's words, not by its XML", () => {
    const block = '<skill name="self-test" location="Skills/self-test/SKILL.md">\nReferences are relative to Skills/self-test.\n\nRun the checks.\n</skill>';
    expect(deriveAutoName(`${block}\n\nvault`)).toBe("Self-test vault");
    expect(deriveAutoName(block)).toBe("Self-test");
    // A name stored by an older release is the cut-off start of the block.
    expect(deriveAutoName('<skill name="self-test" location="Skills/self-test/SKILL.md"> References are')).toBe("Self-test");
  });

  it("strips an attachment context preamble", () => {
    expect(deriveAutoName("<context>\nlots of note text\n</context>\n\nWrite a summary")).toBe("Write a summary");
  });

  // Found by chaos run explore-full-1 (2026-11-11): an attached note made the
  // session title "Focus: The user's request after this line is".
  it("strips the focus hint that follows an attachment context", () => {
    const prompt = assemblePrompt('<context>\nContents of note "Notes/Seed.md":\nseed\n</context>', "Summarize this note");
    expect(deriveAutoName(prompt)).toBe("Summarize this note");
  });

  it("strips an unchanged-context marker and its focus hint", () => {
    const prompt = assemblePrompt(
      "<context unchanged since previous turn. Attached: Notes/Seed.md. Use the read tool to open any attached note if you need the full content.</context>",
      "List the headings",
    );
    expect(deriveAutoName(prompt)).toBe("List the headings");
  });

  it("keeps a user prompt that itself starts with Focus:", () => {
    expect(deriveAutoName("Focus: write the intro first")).toBe("Focus: write the intro first");
  });

  it("strips a leading /skill invocation", () => {
    expect(deriveAutoName("/skill summarize the note")).toBe("Summarize the note");
  });

  it("drops trailing punctuation", () => {
    expect(deriveAutoName("what is this?")).toBe("What is this");
  });

  it("returns undefined for empty input", () => {
    expect(deriveAutoName("   ")).toBeUndefined();
  });
});

describe("ObsidianSessionManager unreadable session files", () => {
  it("lists a session file it cannot read, so history shows it instead of hiding it", async () => {
    const { sm, adapter } = manager();
    const good = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("hello"));
    await adapter.write("sessions/broken.jsonl", '{"type":"action_audit"}\n');

    const sessions = await sm.listSessions();

    expect(sessions.map((session) => session.path).sort()).toEqual([good.path, "sessions/broken.jsonl"].sort());
    expect(sessions.find((session) => session.path === "sessions/broken.jsonl")).toMatchObject({
      unreadable: true,
      messageCount: 0,
    });
    expect(sessions.find((session) => session.path === good.path)?.unreadable).toBeUndefined();
  });

  it("continues the most recent readable session, never an unreadable one", async () => {
    const { sm, adapter } = manager();
    const good = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("hello"));
    await adapter.write("sessions/zz-broken.jsonl", "not json\n");

    // A fresh manager, as on plugin start. The broken file is the newest one.
    const fresh = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await fresh.continueRecentSession(DEFAULTS);

    expect(info.path).toBe(good.path);
  });
});

describe("ObsidianSessionManager.deleteSession", () => {
  it("moves the conversation to the vault trash, so the user can get it back", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("keep me"));
    const fileName = info.path.slice(info.path.lastIndexOf("/") + 1);

    await sm.deleteSession(info.path);

    expect(await adapter.exists(info.path)).toBe(false);
    expect(await adapter.read(`.trash/${fileName}`)).toContain("keep me");
    expect(await sm.listSessions()).toEqual([]);
  });

  it("removes the file for good when the vault trash fails", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    adapter.trashLocal = async () => {
      throw new Error("no .trash");
    };

    await sm.deleteSession(info.path);

    expect(await adapter.exists(info.path)).toBe(false);
    expect(await sm.listSessions()).toEqual([]);
  });
});


describe("session header plugin version", () => {
  const header = (adapter: MemoryAdapter, path: string) => parseSessionEntries(adapter.files.get(path) ?? "")[0];

  it("records the release that created the session and keeps it across a rewrite", async () => {
    const adapter = new MemoryAdapter();
    const sm = new ObsidianSessionManager(
      adapter.asDataAdapter(),
      "sessions",
      "vault:test",
      new SessionWriteRegistry(),
      "1.2.3",
    );
    const { path } = await sm.createSession(DEFAULTS);
    expect(header(adapter, path)).toMatchObject({ type: "session", version: 1, pluginVersion: "1.2.3" });

    await sm.rewriteMessages([userMessage("rewound")]);
    expect(header(adapter, path)).toMatchObject({ pluginVersion: "1.2.3" });
  });

  it("takes the version from the plugin manifest", async () => {
    const adapter = new MemoryAdapter();
    const app = { vault: { adapter: adapter.asDataAdapter(), getName: () => "test", configDir: ".obsidian" } };
    const plugin = { manifest: { id: "agentic-chat", version: "9.8.7", dir: ".obsidian/plugins/agentic-chat" } };
    const sm = ObsidianSessionManager.forPlugin(app as never, plugin as never, new SessionWriteRegistry());
    const { path } = await sm.createSession(DEFAULTS);
    expect(header(adapter, path)).toMatchObject({ pluginVersion: "9.8.7" });
  });
});

describe("a transcript rewrite keeps every entry that is not transcript", () => {
  const NOT_TRANSCRIPT = ["file_checkpoint", "diagnostics", "plan_tracker", "future_entry"];

  async function sessionWithSideEntries(): Promise<{ sm: ObsidianSessionManager; adapter: MemoryAdapter; path: string }> {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("first"));
    await sm.appendFileCheckpoint({
      version: 1,
      id: "cp-1",
      toolCallId: "call-1",
      toolName: "write",
      createdAt: "2026-12-07T10:00:00.000Z",
      entries: [{ kind: "content", path: "Notes/A.md", before: "the text before the edit" }],
    });
    await sm.appendDiagnostics({ code: "doctor-ok", count: 1 });
    await sm.appendMessage(userMessage("second"));
    // A legacy entry and one a newer version wrote: 1.x keeps data it does not understand.
    const lines = (adapter.files.get(info.path) ?? "").trimEnd().split("\n");
    const leaf = (JSON.parse(lines.at(-1) ?? "{}") as { id: string }).id;
    lines.push(JSON.stringify({ type: "plan_tracker", id: "pt-1", parentId: leaf, timestamp: "2026-12-07T10:01:00.000Z", state: { steps: 2 } }));
    lines.push(JSON.stringify({ type: "future_entry", id: "fe-1", parentId: "pt-1", timestamp: "2026-12-07T10:02:00.000Z", payload: { keep: "me" } }));
    adapter.files.set(info.path, `${lines.join("\n")}\n`);
    await sm.loadSession(info.path);
    return { sm, adapter, path: info.path };
  }

  function sideEntries(adapter: MemoryAdapter, path: string): Array<Record<string, unknown>> {
    return parseSessionEntries(adapter.files.get(path) ?? "")
      .filter((entry) => NOT_TRANSCRIPT.includes(entry.type))
      .map((entry) => {
        const { id: _id, parentId: _parentId, ...rest } = entry as unknown as Record<string, unknown>;
        return rest;
      });
  }

  it("a rewind keeps the file checkpoint body, diagnostics, a legacy entry, and an unknown entry, once each", async () => {
    const { sm, adapter, path } = await sessionWithSideEntries();
    const before = sideEntries(adapter, path);
    expect(before.map((entry) => entry.type)).toEqual(NOT_TRANSCRIPT);

    await sm.rewriteMessages([userMessage("first")]);
    await sm.rewriteMessages([userMessage("first")]);

    expect(sideEntries(adapter, path)).toEqual(before);
    expect(adapter.files.get(path)).toContain("the text before the edit");
    expect(sm.buildSessionContext().messages).toHaveLength(1);
  });

  it("keeps a compaction keeps them too", async () => {
    const { sm, adapter, path } = await sessionWithSideEntries();
    const before = sideEntries(adapter, path);
    const summary = userMessage("<conversation-summary>first and second</conversation-summary>");

    await sm.rewriteMessages([summary, userMessage("second")]);

    expect(sideEntries(adapter, path)).toEqual(before);
    expect(sm.buildSessionContext().messages).toHaveLength(2);
  });

  it("keeps a pending report entry it cannot parse or with unknown fields verbatim", async () => {
    const { sm, adapter, path } = await sessionWithSideEntries();
    const entries = parseSessionEntries(adapter.files.get(path) ?? "");
    const sessionId = entries[0]?.id ?? "";
    const message = subagentReport("sa-1", "call-1", "future findings");
    const lines = (adapter.files.get(path) ?? "").trimEnd().split("\n");
    const leaf = (JSON.parse(lines.at(-1) ?? "{}") as { id: string }).id;
    const futurePending = {
      type: "pending_report",
      id: "pr-future",
      parentId: leaf,
      timestamp: "2026-12-07T10:03:00.000Z",
      sessionId,
      message,
      futureField: { keep: "me" },
    };
    const malformedDone = {
      type: "pending_report_done",
      id: "prd-malformed",
      parentId: "pr-future",
      timestamp: "2026-12-07T10:04:00.000Z",
      sessionId,
      futureFlag: true,
    };
    lines.push(JSON.stringify(futurePending), JSON.stringify(malformedDone));
    adapter.files.set(path, `${lines.join("\n")}\n`);
    await sm.loadSession(path);
    await sm.rewriteMessages([userMessage("rewound")]);
    const kept = parseSessionEntries(adapter.files.get(path) ?? "")
      .filter((entry) => entry.type === "pending_report" || entry.type === "pending_report_done")
      .map((entry) => {
        const { id: _id, parentId: _parentId, ...rest } = entry as unknown as Record<string, unknown>;
        return rest;
      });
    const strip = (entry: Record<string, unknown>) => {
      const { id: _id, parentId: _parentId, ...rest } = entry;
      return rest;
    };
    expect(kept).toEqual([strip(futurePending), strip(malformedDone)]);
    expect(sm.pendingReports()).toEqual([]);
  });
});

describe("overlapping appends (#633)", () => {
  it("two appends that overlap both stay on the chain, in call order, in memory and on disk", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    await Promise.all([sm.appendMessage(userMessage("first")), sm.appendMessage(userMessage("second"))]);
    const texts = (messages: AgentMessage[]) => messages.map((m) => (m.content as Array<{ text: string }>)[0]?.text);
    expect(texts(sm.buildSessionContext().messages)).toEqual(["first", "second"]);
    const onDisk = parseSessionEntries(adapter.files.get(info.path) ?? "").filter((entry) => entry.type === "message");
    expect(onDisk).toHaveLength(2);
    expect(onDisk[1]?.parentId).toBe(onDisk[0]?.id);
    const reloaded = await sm.loadSession(info.path);
    expect(reloaded.path).toBe(info.path);
    expect(texts(sm.buildSessionContext().messages)).toEqual(["first", "second"]);
  });

  /** Hold the next adapter append until `release()`; later appends pass. `release.started` settles once that append is on disk-wait. */
  function holdNextAppend(adapter: MemoryAdapter, method: "append" | "write" = "append"): (() => void) & { started: Promise<void> } {
    const realAppend = adapter[method].bind(adapter);
    let release!: () => void;
    let markStarted!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    let hold = true;
    adapter[method] = async (path: string, data: string) => {
      if (hold) {
        hold = false;
        markStarted();
        await held;
      }
      return realAppend(path, data);
    };
    return Object.assign(() => release(), { started });
  }
  const messagesIn = (adapter: MemoryAdapter, path: string) =>
    parseSessionEntries(adapter.files.get(path) ?? "").filter((entry) => entry.type === "message");
  const textsOf = (messages: AgentMessage[]) => messages.map((m) => (m.content as Array<{ text: string }>)[0]?.text);
  /** Every message in the file is on one chain: each one's parent is the one before it. */
  const expectOneChain = (adapter: MemoryAdapter, path: string, count: number) => {
    const messages = messagesIn(adapter, path);
    expect(messages).toHaveLength(count);
    for (let k = 1; k < messages.length; k += 1) expect(messages[k]?.parentId).toBe(messages[k - 1]?.id);
  };

  it("appends queued before a session swap land in their own session, chained, and not in the new one", async () => {
    const { sm, adapter } = manager();
    const second = await sm.createSession(DEFAULTS);
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const pending = [sm.appendMessage(userMessage("slow")), sm.appendMessage(userMessage("queued 1")), sm.appendMessage(userMessage("queued 2"))];
    await release.started;
    // The swap lands while the first append is still on disk-wait: a load of another file does not wait for it.
    await sm.loadSession(second.path);
    release();
    await Promise.all(pending);
    expectOneChain(adapter, first.path, 3);
    expect(messagesIn(adapter, second.path)).toHaveLength(0);
    expect(sm.buildSessionContext().messages).toEqual([]);
    await sm.loadSession(first.path);
    expect(textsOf(sm.buildSessionContext().messages)).toEqual(["slow", "queued 1", "queued 2"]);
  });

  it("a swap by a new session also leaves queued appends in their own session", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const pending = [sm.appendMessage(userMessage("slow")), sm.appendMessage(userMessage("queued"))];
    await release.started;
    const second = await sm.createSession(DEFAULTS);
    release();
    await Promise.all(pending);
    expectOneChain(adapter, first.path, 2);
    expect(messagesIn(adapter, second.path)).toHaveLength(0);
  });

  it("a swap back to the session waits for its own writes, so the chain does not fork", async () => {
    const { sm, adapter } = manager();
    const second = await sm.createSession(DEFAULTS);
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const pending = [sm.appendMessage(userMessage("slow")), sm.appendMessage(userMessage("queued"))];
    await release.started;
    await sm.loadSession(second.path);
    const back = sm.loadSession(first.path);
    release();
    await Promise.all([...pending, back]);
    await sm.appendMessage(userMessage("after"));
    expectOneChain(adapter, first.path, 3);
    expect(textsOf(sm.buildSessionContext().messages)).toEqual(["slow", "queued", "after"]);
  });

  it("a swap back that reads slowly never replaces the transcript with what it read before a write landed", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("one"));
    const release = holdNextAppend(adapter);
    const appended = sm.appendMessage(userMessage("two"));
    await release.started;
    await sm.createSession(DEFAULTS);
    const read = adapter.read.bind(adapter);
    let deliver = (): void => undefined;
    const delivered = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    vi.spyOn(adapter, "read").mockImplementationOnce(async (path) => {
      const content = await read(path);
      await delivered;
      return content;
    });
    const loaded = sm.loadSession(first.path);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await appended;
    deliver();
    await loaded;
    await sm.appendMessage(userMessage("three"));
    expectOneChain(adapter, first.path, 3);
  });

  it("a write that lands after the generation moved but before the swap still chains the next one (production swap order)", async () => {
    const { sm, adapter } = manager();
    const second = await sm.createSession(DEFAULTS);
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const slow = sm.appendMessage(userMessage("slow"));
    await release.started;
    // A committed swap moves the generation first, then loads (session-actions).
    sm.beginConversation();
    release();
    await slow;
    await sm.appendMessage(userMessage("queued"));
    // The swap has not moved the pointer yet: memory keeps both, with no hole.
    expect(textsOf(sm.buildSessionContext().messages)).toEqual(["slow", "queued"]);
    await sm.loadSession(second.path);
    expectOneChain(adapter, first.path, 2);
  });

  it("an append queued for a session that is then deleted does not recreate its file", async () => {
    const { sm, adapter } = manager();
    const other = await sm.createSession(DEFAULTS);
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const slow = sm.appendMessage(userMessage("slow"));
    await release.started;
    await sm.loadSession(other.path);
    const queued = sm.appendMessage(userMessage("for the other session"));
    // A delete waits for that file's own writes, then refuses the rest.
    const deleted = sm.deleteSession(first.path);
    release();
    await expect(slow).resolves.toEqual(expect.any(String));
    await deleted;
    await queued;
    expect(adapter.files.has(first.path)).toBe(false);
    expect(messagesIn(adapter, other.path)).toHaveLength(1);
  });

  it("an append for a deleted active session is refused, not written anywhere", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const slow = sm.appendMessage(userMessage("slow"));
    await release.started;
    const deleted = sm.deleteSession(first.path);
    // Called after the delete but before it runs: still bound to the deleted file.
    const queued = sm.appendMessage(userMessage("queued"));
    release();
    await slow;
    await deleted;
    await expect(queued).rejects.toThrow(/session changed/i);
    expect(adapter.files.has(first.path)).toBe(false);
    await expect(sm.appendMessage(userMessage("no session"))).rejects.toThrow(/no active session/i);
  });

  it("a session that is there again after a delete can be written", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("before"));
    const bytes = adapter.files.get(first.path) ?? "";
    await sm.deleteSession(first.path);
    // Restored from the vault trash to its old path.
    adapter.files.set(first.path, bytes);
    await sm.loadSession(first.path);
    await sm.appendMessage(userMessage("after"));
    expect(textsOf(sm.buildSessionContext().messages)).toEqual(["before", "after"]);
  });

  it("a delete that fails leaves the session writable", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    adapter.exists = async () => {
      throw new Error("disk gone");
    };
    await expect(sm.deleteSession(first.path)).rejects.toThrow("disk gone");
    await sm.appendMessage(userMessage("still here"));
    expect(messagesIn(adapter, first.path)).toHaveLength(1);
  });

  it("a rename of an inactive session waits for its queued writes and chains after them", async () => {
    const { sm, adapter } = manager();
    const second = await sm.createSession(DEFAULTS);
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const pending = [sm.appendMessage(userMessage("slow")), sm.appendMessage(userMessage("queued"))];
    await release.started;
    await sm.loadSession(second.path);
    const renamed = sm.renameSession(first.path, "Renamed");
    release();
    await Promise.all([...pending, renamed]);
    const entries = parseSessionEntries(adapter.files.get(first.path) ?? "");
    const info = entries.at(-1);
    expect(info?.type).toBe("session_info");
    expect((info as { parentId?: string | null } | undefined)?.parentId).toBe(messagesIn(adapter, first.path).at(-1)?.id);
    await sm.loadSession(first.path);
    expect(sm.getActiveSessionInfo()?.name).toBe("Renamed");
    expect(textsOf(sm.buildSessionContext().messages)).toEqual(["slow", "queued"]);
  });

  it("a rename that runs after a load of the same session keeps the transcript in one chain", async () => {
    const { sm } = manager();
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("hello"));
    await sm.createSession(DEFAULTS);
    const loaded = sm.loadSession(first.path);
    const renamed = sm.renameSession(first.path, "Renamed");
    await Promise.all([loaded, renamed]);
    await sm.appendMessage(userMessage("after"));
    expect(textsOf(sm.buildSessionContext().messages)).toEqual(["hello", "after"]);
    expect(sm.getActiveSessionInfo().name).toBe("Renamed");
  });

  it("a compaction that lands during a swap commit leaves no hole in the transcript", async () => {
    const { sm, adapter } = manager();
    await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("old"));
    await sm.appendMessage(userMessage("kept"));
    const release = holdNextAppend(adapter);
    const compacted = sm.appendCompaction(userMessage("summary"), 1);
    await release.started;
    sm.beginConversation();
    release();
    await compacted;
    await sm.appendMessage(userMessage("after"));
    expect(textsOf(sm.buildSessionContext().messages)).toEqual(["summary", "kept", "after"]);
  });

  it("a compaction queued before a swap never lands in the new session", async () => {
    const { sm, adapter } = manager();
    const second = await sm.createSession(DEFAULTS);
    const first = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("old"));
    const release = holdNextAppend(adapter);
    const pending = sm.appendMessage(userMessage("slow"));
    const compacted = sm.appendCompaction(userMessage("summary"), 1);
    await release.started;
    await sm.loadSession(second.path);
    release();
    await pending;
    await expect(compacted).rejects.toThrow(/Session changed/);
    expect(adapter.files.get(second.path)).not.toContain('"compaction"');
    expect(adapter.files.get(first.path)).not.toContain('"compaction"');
  });

  it("a delete that fails after the file reached the trash never recreates it", async () => {
    const { sm, adapter } = manager();
    const first = await sm.createSession(DEFAULTS);
    const exists = adapter.exists.bind(adapter);
    let trashed = false;
    vi.spyOn(adapter, "trashLocal").mockImplementation(async (path) => {
      adapter.files.delete(path);
      trashed = true;
    });
    let failed = false;
    vi.spyOn(adapter, "exists").mockImplementation(async (path) => {
      if (trashed && !failed) {
        failed = true;
        throw new Error("disk");
      }
      return exists(path);
    });
    await expect(sm.deleteSession(first.path)).rejects.toThrow("disk");
    await expect(sm.appendMessage(userMessage("late"))).rejects.toThrow(/Session changed/);
    expect(adapter.files.has(first.path)).toBe(false);
  });

  it("a rewrite queued before a swap never rewrites the new session", async () => {
    const { sm, adapter } = manager();
    const second = await sm.createSession(DEFAULTS);
    await sm.appendMessage(userMessage("second's own"));
    const first = await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter);
    const slow = sm.appendMessage(userMessage("slow"));
    await release.started;
    const rewrite = sm.rewriteMessages([userMessage("rewritten")]);
    await sm.loadSession(second.path);
    release();
    await slow;
    await expect(rewrite).rejects.toThrow(/session changed/i);
    expect(textsOf(messagesIn(adapter, second.path).map((entry) => (entry as { message: AgentMessage }).message))).toEqual(["second's own"]);
    expect(messagesIn(adapter, first.path)).toHaveLength(1);
  });

  it("an append called while a new session's header is being written lands after the header", async () => {
    const { sm, adapter } = manager();
    await sm.createSession(DEFAULTS);
    const release = holdNextAppend(adapter, "write");
    const created = sm.createSession(DEFAULTS);
    await release.started;
    const early = sm.appendMessage(userMessage("early"));
    // Time for an append that does not queue to reach the file first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const info = await created;
    await early;
    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    expect(entries[0]?.type).toBe("session");
    expect(messagesIn(adapter, info.path)).toHaveLength(1);
  });

  it("a failed checkpoint write does not slim the retry", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    const checkpoint = {
      version: 1 as const,
      id: "cp",
      toolCallId: "call-cp",
      toolName: "write",
      createdAt: "2026-12-13T10:00:00.000Z",
      entries: [{ kind: "content" as const, path: "Notes/A.md", before: "body one" }],
    };
    adapter.failNextAppend(info.path, new Error("disk full"));
    await expect(sm.appendFileCheckpoint(checkpoint)).rejects.toThrow("disk full");
    await sm.appendFileCheckpoint(checkpoint);
    expect(adapter.files.get(info.path)).toContain("body one");
  });

  it("forgets the write state of sessions it left", async () => {
    const { sm } = manager();
    for (let k = 0; k < 5; k += 1) {
      const info = await sm.createSession(DEFAULTS);
      await sm.appendMessage(userMessage(`m${k}`));
      if (k % 2 === 0) await sm.deleteSession(info.path);
    }
    expect((sm as unknown as { fileWrites: Map<string, unknown> }).fileWrites.size).toBeLessThanOrEqual(1);
  });

  it("a queued checkpoint slims against its own session, not the one active when it runs", async () => {
    const { sm, adapter } = manager();
    const second = await sm.createSession(DEFAULTS);
    await sm.createSession(DEFAULTS);
    const checkpoint = (id: string, before: string) => ({
      version: 1 as const,
      id,
      toolCallId: `call-${id}`,
      toolName: "write",
      createdAt: "2026-12-13T10:00:00.000Z",
      entries: [{ kind: "content" as const, path: "Notes/A.md", before }],
    });
    const release = holdNextAppend(adapter);
    const pending = [sm.appendMessage(userMessage("slow")), sm.appendFileCheckpoint(checkpoint("a1", "A body"))];
    await release.started;
    await sm.loadSession(second.path);
    release();
    await Promise.all(pending);
    await sm.appendFileCheckpoint(checkpoint("b1", "B body"));
    const inSecond = parseSessionEntries(adapter.files.get(second.path) ?? "").filter((entry) => entry.type === "file_checkpoint");
    expect(JSON.stringify(inSecond)).toContain("B body");
  });

  it("an append that fails does not block or fork the next one", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    const realAppend = adapter.append.bind(adapter);
    let failNext = true;
    adapter.append = async (path: string, data: string) => {
      if (failNext) {
        failNext = false;
        throw new Error("disk full");
      }
      return realAppend(path, data);
    };
    const results = await Promise.allSettled([sm.appendMessage(userMessage("lost")), sm.appendMessage(userMessage("kept"))]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    const onDisk = parseSessionEntries(adapter.files.get(info.path) ?? "").filter((entry) => entry.type === "message");
    expect(onDisk).toHaveLength(1);
    const texts = sm.buildSessionContext().messages.map((m) => (m.content as Array<{ text: string }>)[0]?.text);
    expect(texts).toEqual(["kept"]);
  });
});

describe("checkpoint slimming and damaged parent links", () => {
  it("keeps the first real before-body after a checkpoint that created the file", async () => {
    const { sm, adapter } = manager();
    const info = await sm.createSession(DEFAULTS);
    const checkpoint = (id: string, before: string | null) =>
      sm.appendFileCheckpoint({ version: 1, id, toolCallId: id, toolName: "write", createdAt: "2026-12-13T10:00:00.000Z", entries: [{ kind: "content", path: "A.md", before }] });
    await checkpoint("cp-1", null);
    await checkpoint("cp-2", "created-body");

    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "").filter((e) => e.type === "file_checkpoint");
    expect(entries.map((e) => (e.checkpoint.entries[0] as { before: string | null }).before)).toEqual([null, "created-body"]);
  });
});
