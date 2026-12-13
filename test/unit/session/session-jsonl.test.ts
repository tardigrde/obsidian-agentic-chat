import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  buildSessionContext,
  createSessionHeader,
  getLastLeafId,
  parseSessionEntries,
  serializeSessionEntries,
  type SessionEntry,
} from "../../../src/session/jsonl";

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function messageText(message: AgentMessage): string {
  return (message as unknown as { content: [{ text: string }] }).content[0].text;
}

describe("session jsonl", () => {
  it("round-trips entries through serialize/parse and skips blank lines", () => {
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault", "2026-06-13T00:00:00.000Z"),
      { type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("hi") },
    ];
    const serialized = `${serializeSessionEntries(entries)}\n\n`;
    expect(parseSessionEntries(serialized)).toEqual(entries);
  });

  it("walks the parent chain to reconstruct the active branch", () => {
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault"),
      { type: "model_change", id: "c1", parentId: null, timestamp: "t", provider: "openrouter", modelId: "x/y" },
      { type: "thinking_level_change", id: "c2", parentId: "c1", timestamp: "t", thinkingLevel: "high" },
      { type: "message", id: "m1", parentId: "c2", timestamp: "t", message: userMessage("first") },
      { type: "message", id: "m2", parentId: "m1", timestamp: "t", message: userMessage("second") },
    ];
    const context = buildSessionContext(entries, "m2");
    expect(context.messages).toHaveLength(2);
    expect(context.model).toEqual({ provider: "openrouter", modelId: "x/y" });
    expect(context.thinkingLevel).toBe("high");
    expect(getLastLeafId(entries)).toBe("m2");
  });

  it("ignores action audit entries when reconstructing replay context", () => {
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault"),
      { type: "model_change", id: "c1", parentId: null, timestamp: "t", provider: "openrouter", modelId: "x/y" },
      { type: "message", id: "m1", parentId: "c1", timestamp: "t", message: userMessage("first") },
      {
        type: "action_audit",
        id: "a1",
        parentId: "m1",
        timestamp: "2026-06-26T09:00:00.000Z",
        event: {
          category: "tool_call",
          action: "start",
          timestamp: "2026-06-26T09:00:00.000Z",
          toolCallId: "call-1",
          toolName: "write",
          touchedFiles: ["Notes/A.md"],
        },
      },
      { type: "message", id: "m2", parentId: "a1", timestamp: "t", message: userMessage("second") },
      {
        type: "action_audit",
        id: "a2",
        parentId: "m2",
        timestamp: "2026-06-26T09:00:01.000Z",
        event: {
          category: "approval",
          action: "decision",
          timestamp: "2026-06-26T09:00:01.000Z",
          decision: "approved",
          toolCallId: "call-1",
          toolName: "write",
          touchedFiles: ["Notes/A.md"],
        },
      },
      {
        type: "file_checkpoint",
        id: "fc1",
        parentId: "a2",
        timestamp: "2026-06-26T09:00:02.000Z",
        checkpoint: {
          version: 1,
          id: "checkpoint-call-1",
          toolCallId: "call-1",
          toolName: "write",
          createdAt: "2026-06-26T09:00:02.000Z",
          entries: [{ kind: "content", path: "Notes/A.md", before: "old" }],
        },
      },
    ];

    const context = buildSessionContext(entries);

    expect(getLastLeafId(entries)).toBe("fc1");
    expect(context.messages.map((message) => (message as unknown as { content: [{ text: string }] }).content[0].text))
      .toEqual(["first", "second"]);
    expect(context.model).toEqual({ provider: "openrouter", modelId: "x/y" });
  });

  it("ignores legacy plan_tracker entries when replaying an old session", () => {
    // Older session files still contain plan_tracker entries from the removed
    // tracker. They must stay out of the replayed transcript, and the rest of
    // the session must load unchanged.
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault"),
      { type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("first") },
      {
        type: "plan_tracker",
        id: "p1",
        parentId: "m1",
        timestamp: "2026-06-26T12:00:00.000Z",
        state: {
          version: 1,
          title: "Goal",
          updatedAt: "2026-06-26T12:00:00.000Z",
          items: [
            {
              id: "1",
              title: "Checkpoint",
              status: "done",
              testStatus: "passed",
              checkpointCommit: "abc123",
              updatedAt: "2026-06-26T12:00:00.000Z",
            },
          ],
        },
      },
      { type: "message", id: "m2", parentId: "p1", timestamp: "t", message: userMessage("second") },
    ];

    expect(buildSessionContext(entries).messages.map((message) => messageText(message))).toEqual(["first", "second"]);
    expect(getLastLeafId(entries)).toBe("m2");
  });

  it("builds [summary, ...kept, ...later] from the latest compaction entry", () => {
    const summary = userMessage("summary");
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault"),
      { type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("one") },
      { type: "message", id: "m2", parentId: "m1", timestamp: "t", message: userMessage("two") },
      { type: "message", id: "m3", parentId: "m2", timestamp: "t", message: userMessage("three") },
      { type: "message", id: "m4", parentId: "m3", timestamp: "t", message: userMessage("four") },
      {
        type: "compaction",
        id: "c1",
        parentId: "m4",
        timestamp: "t",
        summary,
        firstKeptEntryId: "m3",
      },
      { type: "message", id: "m5", parentId: "c1", timestamp: "t", message: userMessage("five") },
    ];

    expect(buildSessionContext(entries).messages.map(messageText)).toEqual([
      "summary",
      "three",
      "four",
      "five",
    ]);
  });

  it("uses only the latest compaction when several are on the branch", () => {
    const entries: SessionEntry[] = [
      createSessionHeader("sid", "vault"),
      { type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("one") },
      { type: "message", id: "m2", parentId: "m1", timestamp: "t", message: userMessage("two") },
      { type: "message", id: "m3", parentId: "m2", timestamp: "t", message: userMessage("three") },
      { type: "message", id: "m4", parentId: "m3", timestamp: "t", message: userMessage("four") },
      {
        type: "compaction",
        id: "c1",
        parentId: "m4",
        timestamp: "t",
        summary: userMessage("summary one"),
        firstKeptEntryId: "m3",
      },
      { type: "message", id: "m5", parentId: "c1", timestamp: "t", message: userMessage("five") },
      { type: "message", id: "m6", parentId: "m5", timestamp: "t", message: userMessage("six") },
      {
        type: "compaction",
        id: "c2",
        parentId: "m6",
        timestamp: "t",
        summary: userMessage("summary two"),
        firstKeptEntryId: "m5",
      },
      { type: "message", id: "m7", parentId: "c2", timestamp: "t", message: userMessage("seven") },
    ];

    expect(buildSessionContext(entries).messages.map(messageText)).toEqual([
      "summary two",
      "five",
      "six",
      "seven",
    ]);
  });

  it("returns an empty branch for a null leaf", () => {
    const entries: SessionEntry[] = [createSessionHeader("sid", "vault")];
    expect(buildSessionContext(entries, null).messages).toHaveLength(0);
    expect(getLastLeafId(entries)).toBeNull();
  });

  it("skips null and message-less lines without losing the valid messages", () => {
    const header = createSessionHeader("sid", "vault");
    const one = { type: "message", id: "m1", parentId: null, timestamp: "t", message: userMessage("one") };
    const two = { type: "message", id: "m2", parentId: "m1", timestamp: "t", message: userMessage("two") };
    const lines = [
      JSON.stringify(header),
      JSON.stringify(one),
      "null",
      "42",
      JSON.stringify({ type: "message", id: "bad1", parentId: "m1", timestamp: "t" }),
      JSON.stringify({ type: "message", id: "bad2", parentId: "m1", timestamp: "t", message: "a string" }),
      JSON.stringify({ type: "message", id: "bad3", parentId: "m1", timestamp: "t", message: { content: [] } }),
      JSON.stringify(two),
    ];
    const entries = parseSessionEntries(`${lines.join("\n")}\n`);
    expect(entries).toHaveLength(3);
    expect(buildSessionContext(entries).messages.map(messageText)).toEqual(["one", "two"]);
  });

  it("does not loop on skipped lines that point at each other", () => {
    // An endless loop would only hang the run: end it after 1000 lookups and assert the count.
    const get = Map.prototype.get;
    let reads = 0;
    const spy = vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
      reads += 1;
      return reads > 1_000 ? undefined : (get.call(this, key) as unknown);
    });
    try {
      const lines = [
        createSessionHeader("sid", "vault"),
        { id: "a", parentId: "b" },
        { id: "b", parentId: "a" },
        { type: "message", id: "m1", parentId: "a", timestamp: "t", message: userMessage("one") },
      ];
      expect(parseSessionEntries(lines.map((line) => JSON.stringify(line)).join("\n"))).toHaveLength(2);
      expect(reads).toBeLessThan(1_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the history before a skipped line that later entries point to", () => {
    const at = { type: "message", timestamp: "t" };
    const lines = [
      createSessionHeader("sid", "vault"),
      { ...at, id: "m1", parentId: null, message: userMessage("one") },
      { ...at, id: "bad1", parentId: "m1" },
      { ...at, id: "bad2", parentId: "bad1" },
      { ...at, id: "m2", parentId: "bad2", message: userMessage("two") },
    ];
    const entries = parseSessionEntries(lines.map((line) => JSON.stringify(line)).join("\n"));
    expect(buildSessionContext(entries).messages.map(messageText)).toEqual(["one", "two"]);
  });

  it("builds a context for entries whose parents point at each other", () => {
    const at = { type: "message", timestamp: "t" };
    const lines = [
      createSessionHeader("sid", "vault"),
      { ...at, id: "a", parentId: "b", message: userMessage("one") },
      { ...at, id: "b", parentId: "a", message: userMessage("two") },
    ];
    const entries = parseSessionEntries(lines.map((line) => JSON.stringify(line)).join("\n"));
    // An endless walk would only hang the run: end it after 1000 lookups and assert the count.
    const get = Map.prototype.get;
    let reads = 0;
    const spy = vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
      reads += 1;
      return reads > 1_000 ? undefined : (get.call(this, key) as unknown);
    });
    try {
      expect(buildSessionContext(entries).messages.map(messageText)).toEqual(["one", "two"]);
      expect(reads).toBeLessThan(1_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("tolerates a legacy header that still carries retired project fields", () => {
    // Sessions written before the projects feature was removed have projectId /
    // projectName on the header. Parsing must keep working (and keep the extra
    // keys verbatim) so old sessions load, list, and resume unchanged.
    const legacyLine = JSON.stringify({
      type: "session",
      version: 1,
      id: "sid",
      timestamp: "2026-06-13T00:00:00.000Z",
      cwd: "vault",
      projectId: "alpha",
      projectIdName: "Alpha",
    });
    const entries = parseSessionEntries(`${legacyLine}\n`);
    expect(entries).toHaveLength(1);
    const header = entries[0] as unknown as Record<string, unknown>;
    expect(header.type).toBe("session");
    expect(header.projectId).toBe("alpha");
    expect(buildSessionContext(entries).messages).toHaveLength(0);
  });
});
