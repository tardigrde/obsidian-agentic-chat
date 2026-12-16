import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { messageText } from "../../../src/agent/message-content";
import { sentUserText } from "../../../src/agent/prompt-context";
import { approvalRecordsFromEntries } from "../../../src/agent/approval-outcomes";
import { getSessionName, getTabLabel } from "../../../src/session/session-summary";
import { attempt } from "../support/attempt";
import { parseSessionEntries, type SessionEntry } from "../../../src/session/jsonl";

function asMessage(value: unknown): AgentMessage {
  return value as AgentMessage;
}

describe("M22 stored readers assume unguaranteed shapes", () => {
  it.fails("A01-M22: messageText tolerates a null content block", () => {
    const read = attempt(() => messageText(asMessage({ role: "user", content: [null, { type: "text", text: "hi" }] })));
    expect(read.error).toBeUndefined();
    expect(read.value).toBe("hi");
  });

  it.fails("A01-M22: sentUserText tolerates null content and null parts", () => {
    const messages = [
      asMessage({ role: "user", content: null }),
      asMessage({ role: "user", content: [null, { type: "text", text: "hi" }] }),
    ];
    const read = attempt(() => sentUserText(messages));
    expect(read.error).toBeUndefined();
    expect(read.value).toContain("hi");
  });

  it.fails("A01-M22: approval records tolerate an action_audit without an event (parser-accepted)", () => {
    const entries = parseSessionEntries(
      `${JSON.stringify({ type: "action_audit", id: "a1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z" })}\n`,
    );
    expect(entries).toHaveLength(1);
    const read = attempt(() => approvalRecordsFromEntries(entries));
    expect(read.error).toBeUndefined();
    expect(read.value).toEqual(new Map());
  });

  it.fails("A01-M22: session name tolerates a non-text name", () => {
    const entries = [{ type: "session_info", id: "s1", parentId: null, timestamp: "x", name: 42 }] as unknown as SessionEntry[];
    const read = attempt(() => getSessionName(entries));
    expect(read.error).toBeUndefined();
    expect(read.value).toBeUndefined();
  });

  it.fails("A01-M22: tab label tolerates a non-text label", () => {
    const entries = [{ type: "tab_label", id: "t1", parentId: null, timestamp: "x", label: 42 }] as unknown as SessionEntry[];
    const read = attempt(() => getTabLabel(entries));
    expect(read.error).toBeUndefined();
    expect(read.value).toBeUndefined();
  });
});
