import { describe, expect, it } from "vitest";
import { sanitizeSessionText } from "../../../scripts/lib/sanitize-session.mjs";

interface SanitizedEntry {
  type: string;
  id: string;
  parentId?: string;
  firstKeptEntryId?: string;
  message?: { content: unknown[] };
  summary?: { content: Array<{ text?: string }> };
}

describe("sanitizeSessionText (structure-only session fixtures, owner 2026-12-07)", () => {
  const PRIVATE = ["Secret plan for Anna", "Notes/Private/diary.md", "my api key is sk-123", "summary of my week"];
  const session = [
    { type: "session", version: 1, id: "s1", timestamp: "2026-12-01T10:00:00.000Z", cwd: "vault:Private Vault", pluginVersion: "1.0.2" },
    {
      type: "message",
      id: "m1",
      parentId: "s1",
      timestamp: "2026-12-01T10:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: PRIVATE[0] }], timestamp: 1 },
    },
    {
      type: "message",
      id: "m2",
      parentId: "m1",
      timestamp: "2026-12-01T10:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_1", name: "read", arguments: { path: PRIVATE[1], note: PRIVATE[2] } },
          { type: "toolCall", id: "call_2", name: "mcp__plugin_myserver_ab12__tasks_list", arguments: {} },
        ],
        responseId: "gen-1795813220-account-trace",
        provider: "openrouter",
        model: "deepseek/deepseek-v4.1-flash",
        stopReason: "toolUse",
        usage: { input: 10, output: 2, cost: { total: 0.001 } },
        timestamp: 2,
      },
    },
    { type: "compaction", id: "c1", parentId: "m2", timestamp: "2026-12-01T10:00:03.000Z", firstKeptEntryId: "m2", summary: { role: "user", content: [{ type: "text", text: `<conversation-summary>${PRIVATE[3]}</conversation-summary>` }], timestamp: 3 } },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n");

  it("removes every piece of private text and keeps the structure the loader reads", () => {
    const out = sanitizeSessionText(`${session}\n`);
    for (const text of PRIVATE) expect(out).not.toContain(text);
    expect(out).not.toContain("Private Vault");
    const entries = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as SanitizedEntry);
    expect(entries.map((entry) => [entry.type, entry.id, entry.parentId])).toEqual([
      ["session", "s1", undefined],
      ["message", "m1", "s1"],
      ["message", "m2", "m1"],
      ["compaction", "c1", "m2"],
    ]);
    expect(entries[1]?.message?.content[0]).toEqual({ type: "text", text: "text-20" });
    expect(entries[2]?.message).toMatchObject({
      role: "assistant",
      stopReason: "toolUse",
      provider: "openrouter",
      usage: { input: 10, output: 2, cost: { total: 0.001 } },
      content: [
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "text-22", note: "text-20" } },
        { type: "toolCall", id: "call_2", name: "mcp__server__tasks_list", arguments: {} },
      ],
    });
    // Provider generation ids and MCP server names are traces of the account, not structure.
    expect(out).not.toContain("gen-1795813220");
    expect(out).not.toContain("myserver");
    expect(entries[3]?.firstKeptEntryId).toBe("m2");
    // The loader finds a compaction summary by its tag: the tag stays, its text goes.
    expect(entries[3]?.summary?.content[0]?.text).toBe("<conversation-summary>text-18</conversation-summary>");
  });
});
