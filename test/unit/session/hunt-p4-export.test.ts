import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { exportFileName, sessionToMarkdown } from "../../../src/session/export";
import type { SessionInfo } from "../../../src/session/session-manager";

const info: SessionInfo = {
  id: "s1",
  path: "sessions/x.jsonl",
  createdAt: "2026-06-16T10:00:00.000Z",
  updatedAt: "2026-06-16T11:00:00.000Z",
  name: "Trip planning",
  messageCount: 2,
  firstMessage: "Help me pack",
};

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }] } as unknown as AgentMessage;
}

describe("P4 session export", () => {
  it("A03-M15: marks a failed turn that emitted no content and keeps its provider error", () => {
    const failed = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "Provider returned 503",
      timestamp: 1,
    } as unknown as AgentMessage;
    const md = sessionToMarkdown([user("Help me pack"), failed], info);
    expect(md).toContain("503");
    expect(md).toMatch(/error|failed/i);
  });

  it("A03-M15: does not show a tool call from a failed stream as a plain run call", () => {
    const failedAfterToolCall = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "t1", name: "edit", arguments: {} },
        { type: "text", text: "Editing now" },
      ],
      stopReason: "error",
      errorMessage: "Stream dropped",
      timestamp: 1,
    } as unknown as AgentMessage;
    const md = sessionToMarkdown([user("Edit it"), failedAfterToolCall], info);
    expect(md).toContain("Stream dropped");
    expect(md).not.toMatch(/- `edit`\n/);
  });

  it("A03-M19: keeps the export filename within 255 UTF-8 bytes for CJK titles", () => {
    const name = "会".repeat(90);
    const fileName = exportFileName({ ...info, name }, Date.UTC(2026, 5, 16, 11, 0, 0));
    expect(new TextEncoder().encode(fileName).length).toBeLessThanOrEqual(255);
  });

  it("A03-M19: writes no raw C0 control characters into the export", () => {
    const md = sessionToMarkdown([user("hi")], { ...info, name: "bad\x01name\x1besc" });
    const rawControl = [...md].some((char) => {
      const code = char.charCodeAt(0);
      return (code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f;
    });
    expect(rawControl).toBe(false);
  });
});
