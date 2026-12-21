import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildChatTranscript } from "../../../src/session/chat-transcript";
import { buildSummaryMessage } from "../../../src/agent/compaction";
import { createSessionHeader, type SessionEntry } from "../../../src/session/jsonl";

function user(text: string, timestamp = 1): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp } as AgentMessage;
}

function assistant(text: string, timestamp = 2): AgentMessage {
  return { role: "assistant", content: [{ type: "text", text }], timestamp } as AgentMessage;
}

function compactionAudit(
  id: string,
  event: Record<string, unknown>,
  parentId: string = "m4",
): SessionEntry {
  return {
    type: "action_audit",
    id,
    parentId,
    timestamp: "t",
    event: {
      category: "compaction",
      action: "end",
      timestamp: "t",
      trigger: "manual",
      messageCount: 4,
      userTurns: 2,
      estimatedTokens: 5324,
      contextWindow: 128000,
      ...event,
    },
  } as unknown as SessionEntry;
}

function baseEntries(): SessionEntry[] {
  return [
    createSessionHeader("sid", "vault"),
    { type: "message", id: "m1", parentId: null, timestamp: "t", message: user("alpha") },
    { type: "message", id: "m2", parentId: "m1", timestamp: "t", message: assistant("first answer") },
    { type: "message", id: "m3", parentId: "m2", timestamp: "t", message: user("bravo") },
    { type: "message", id: "m4", parentId: "m3", timestamp: "t", message: assistant("second answer") },
  ];
}

describe("chat transcript", () => {
  it("keeps every branch message around a compaction and places the card where it ran", () => {
    const summary = buildSummaryMessage("## Goal\n- keep the history", 10);
    const entries: SessionEntry[] = [
      ...baseEntries(),
      {
        type: "compaction",
        id: "c1",
        parentId: "m4",
        timestamp: "t",
        summary,
        firstKeptEntryId: "m3",
      },
      compactionAudit("a-end", {
        status: "compacted",
        estimatedTokens: 500,
        conversationAfterTokens: 200,
        overheadTokens: 50,
        contextWindow: 1000,
        replacementMessageCount: 3,
      }, "c1"),
      { type: "message", id: "m5", parentId: "a-end", timestamp: "t", message: user("charlie") },
    ];

    const transcript = buildChatTranscript(entries, "m5");

    expect(
      transcript.messages.map((message) =>
        (message.content as Array<{ text?: string }>)[0]?.text,
      ),
    ).toEqual(["alpha", "first answer", "bravo", "second answer", "charlie"]);
    // The model's context starts at the first kept turn ("bravo").
    expect(transcript.contextStartIndex).toBe(2);
    expect(transcript.items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
      "message",
      "compaction",
      "message",
    ]);
    const card = transcript.items.find((item) => item.kind === "compaction");
    expect(card?.kind === "compaction" && card.summary).toContain("## Goal");
    expect(card?.kind === "compaction" && card.result).toContain("Compacted. Conversation 500 → 200");
  });

  it("keeps every message and card across two compactions and marks the latest cut", () => {
    const first = buildSummaryMessage("first summary", 10);
    const second = buildSummaryMessage("second summary", 20);
    const entries: SessionEntry[] = [
      ...baseEntries(),
      { type: "compaction", id: "c1", parentId: "m4", timestamp: "t", summary: first, firstKeptEntryId: "m3" },
      { type: "message", id: "m5", parentId: "c1", timestamp: "t", message: user("charlie") },
      { type: "message", id: "m6", parentId: "m5", timestamp: "t", message: assistant("third answer") },
      { type: "compaction", id: "c2", parentId: "m6", timestamp: "t", summary: second, firstKeptEntryId: "m5" },
    ];
    const transcript = buildChatTranscript(entries, "c2");
    expect(
      transcript.messages.map((message) =>
        (message.content as Array<{ text?: string }>)[0]?.text,
      ),
    ).toEqual(["alpha", "first answer", "bravo", "second answer", "charlie", "third answer"]);
    expect(transcript.items.filter((item) => item.kind === "compaction")).toHaveLength(2);
    expect(transcript.contextStartIndex).toBe(4);
  });

  it("merges live messages that the session has not saved yet without duplicating kept ones", () => {
    const summary = buildSummaryMessage("short", 10);
    const entries: SessionEntry[] = [
      ...baseEntries(),
      { type: "compaction", id: "c1", parentId: "m4", timestamp: "t", summary, firstKeptEntryId: "m3" },
    ];
    const kept = (entries.find((entry) => entry.id === "m3") as { message: AgentMessage }).message;
    const liveNew = user("delta");
    const transcript = buildChatTranscript(entries, "c1", [summary, kept, liveNew]);

    expect(transcript.messages).toHaveLength(5);
    expect(transcript.messages.at(-1)).toBe(liveNew);
    expect(transcript.messages[2]).toBe(kept);
  });

  it("renders a saved no-gain card with the sizes and the try cost", () => {
    const entries: SessionEntry[] = [
      ...baseEntries(),
      compactionAudit("a-end", {
        status: "skipped",
        reason: "no_gain",
        message: "Nothing compacted. The summary is not smaller.",
        conversationAfterTokens: 5454,
        costUsd: 0.000225,
      }),
    ];

    const transcript = buildChatTranscript(entries, "a-end");
    const notice = transcript.items.find((item) => item.kind === "notice");

    expect(notice?.kind).toBe("notice");
    if (notice?.kind !== "notice") throw new Error("notice missing");
    expect(notice.reason).toBe("no_gain");
    expect(notice.text).toContain("5,324 → 5,454 estimated tokens");
    expect(notice.text).toContain("Try cost $0.0002.");
  });

  it("falls back to compaction_usage cost and message sizes for an older saved no-gain audit", () => {
    const entries: SessionEntry[] = [
      ...baseEntries(),
      compactionAudit("start", { action: "start" }, "m4"),
      {
        type: "compaction_usage",
        id: "u1",
        parentId: "start",
        timestamp: "t",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000225 },
        },
      },
      compactionAudit(
        "end",
        {
          status: "skipped",
          reason: "no_gain",
          message: "Nothing compacted. The summary is not smaller than the conversation it would replace (5324 → 5454 estimated tokens), so the transcript was left unchanged.",
          estimatedTokens: undefined,
        },
        "u1",
      ),
    ] as unknown as SessionEntry[];

    const transcript = buildChatTranscript(entries, "end");
    const notice = transcript.items.find((item) => item.kind === "notice");
    expect(notice?.kind === "notice" && notice.text).toContain("5,324 → 5,454 estimated tokens");
    expect(notice?.kind === "notice" && notice.text).toContain("Try cost $0.0002.");
  });

  it("renders saved failed and stopped cards, and no stop card for automatic compaction", () => {
    const failed = buildChatTranscript(
      [
        ...baseEntries(),
        compactionAudit("fa", {
          status: "skipped",
          reason: "summary_failed",
          message: "Nothing compacted. Summary request failed: upstream error",
          trigger: "auto",
          costUsd: 0.0001,
        }),
      ],
      "fa",
    );
    const failedNotice = failed.items.find((item) => item.kind === "notice");
    expect(failedNotice?.kind === "notice" && failedNotice.text).toContain("Summary request failed: upstream error");

    const stopped = buildChatTranscript(
      [
        ...baseEntries(),
        compactionAudit("sa", {
          status: "skipped",
          reason: "aborted",
          message: "Compaction stopped. Nothing changed.",
          costUsd: 0,
        }),
      ],
      "sa",
    );
    const stoppedNotice = stopped.items.find((item) => item.kind === "notice");
    expect(stoppedNotice?.kind === "notice" && stoppedNotice.text).toBe(
      "Compaction stopped. Nothing changed. Cost $0.00.",
    );

    const autoStopped = buildChatTranscript(
      [
        ...baseEntries(),
        compactionAudit("asa", {
          status: "skipped",
          reason: "aborted",
          message: "Compaction stopped. Nothing changed.",
          trigger: "auto",
          costUsd: 0,
        }),
      ],
      "asa",
    );
    expect(autoStopped.items.some((item) => item.kind === "notice")).toBe(false);
  });
});
