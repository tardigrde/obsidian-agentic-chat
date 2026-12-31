import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  assistantUsage,
  collectToolResults,
  failedLastTurnIndex,
  isRetryTarget,
  lastUserTurn,
  messageImages,
  messageText,
  thinkingText,
  toolCalls,
  toolResultText,
} from "../../../src/agent/message-content";

const msg = (value: unknown): AgentMessage => value as unknown as AgentMessage;

describe("messageText", () => {
  it("returns string content directly", () => {
    expect(messageText(msg({ role: "user", content: "hello" }))).toBe("hello");
  });
  it("concatenates text blocks and ignores others", () => {
    const message = msg({
      role: "assistant",
      content: [
        { type: "text", text: "a" },
        { type: "thinking", thinking: "ignored" },
        { type: "text", text: "b" },
      ],
    });
    expect(messageText(message)).toBe("ab");
  });
  it("returns empty string for non-array, non-string content", () => {
    expect(messageText(msg({ role: "assistant", content: undefined }))).toBe("");
  });
});

describe("thinkingText", () => {
  it("concatenates thinking blocks only", () => {
    const message = msg({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "step1 " },
        { type: "text", text: "answer" },
        { type: "thinking", thinking: "step2" },
      ],
    });
    expect(thinkingText(message)).toBe("step1 step2");
  });
});

describe("toolCalls", () => {
  it("extracts id/name/arguments from toolCall blocks", () => {
    const message = msg({
      role: "assistant",
      content: [
        { type: "text", text: "let me read" },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md" } },
      ],
    });
    expect(toolCalls(message)).toEqual([{ id: "c1", name: "read", arguments: { path: "a.md" } }]);
  });
  it("defaults missing fields", () => {
    const message = msg({ role: "assistant", content: [{ type: "toolCall" }] });
    expect(toolCalls(message)).toEqual([{ id: "", name: "", arguments: {} }]);
  });
});

describe("toolResultText", () => {
  it("returns string content directly", () => {
    expect(toolResultText({ content: "done" })).toBe("done");
  });
  it("joins text blocks with newlines", () => {
    expect(toolResultText({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] })).toBe(
      "a\nb",
    );
  });
  it("returns empty string for missing content", () => {
    expect(toolResultText({})).toBe("");
    expect(toolResultText(null)).toBe("");
  });
});

describe("collectToolResults", () => {
  it("indexes toolResult messages by their call id with error flags", () => {
    const messages = [
      msg({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read" }] }),
      msg({ role: "toolResult", toolCallId: "c1", isError: false, content: "ok" }),
      msg({ role: "toolResult", toolCallId: "c2", isError: true, content: "boom" }),
    ];
    const map = collectToolResults(messages);
    expect(map.get("c1")).toEqual({ text: "ok", isError: false, details: undefined });
    expect(map.get("c2")).toEqual({ text: "boom", isError: true, details: undefined });
    expect(map.size).toBe(2);
  });

  it("carries persisted details so replay can re-derive a stopped subagent's verdict", () => {
    const details = { kind: "subagent", children: [{ agent: "explorer", task: "hang", status: "aborted" }] };
    const messages = [msg({ role: "toolResult", toolCallId: "c1", isError: false, content: "stopped", details })];
    const map = collectToolResults(messages);
    expect(map.get("c1")?.details).toEqual(details);
  });
});

describe("assistantUsage", () => {
  it("returns usage only when tokens were recorded", () => {
    expect(assistantUsage(msg({ usage: { totalTokens: 0 } }))).toBeUndefined();
    expect(assistantUsage(msg({ usage: { totalTokens: 5 } }))).toEqual({ totalTokens: 5 });
    expect(assistantUsage(msg({}))).toBeUndefined();
  });
});

describe("lastUserTurn", () => {
  it("returns the last user text with copies of its image blocks", () => {
    const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
    const messages = [
      msg({ role: "user", content: [{ type: "text", text: "first" }, image] }),
      msg({ role: "assistant", content: [{ type: "text", text: "reply" }] }),
      msg({ role: "user", content: [{ type: "text", text: "second" }, image] }),
    ];

    const turn = lastUserTurn(messages);

    expect(turn).toEqual({ text: "second", images: [image] });
    expect(turn?.images[0]).not.toBe(image);
  });

  it("keeps the vault path of an image, so Ask again can name it", () => {
    const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png", path: "Pics/photo.png" };
    expect(lastUserTurn([msg({ role: "user", content: [{ type: "text", text: "look" }, image] })])?.images).toEqual([image]);
  });

  it("returns an empty image list for a text-only turn", () => {
    expect(lastUserTurn([msg({ role: "user", content: "text only" })])).toEqual({
      text: "text only",
      images: [],
    });
  });

  it("returns undefined when there is no non-empty user turn", () => {
    expect(lastUserTurn([msg({ role: "user", content: "   " })])).toBeUndefined();
  });

  it("skips subagent reports and compaction summaries (A01-M20)", () => {
    const report = `<subagent_report id="sa-1" agent="explorer" status="done" call="call-1">\nfindings\n</subagent_report>`;
    const summary = [{
      type: "text",
      text: "Earlier conversation was summarized to save context:\n\n<conversation-summary>\nfolded\n</conversation-summary>",
    }];
    expect(
      lastUserTurn([
        msg({ role: "user", content: "real question" }),
        msg({ role: "assistant", content: [{ type: "text", text: "ok" }] }),
        msg({ role: "user", content: [{ type: "text", text: report }] }),
        msg({ role: "assistant", content: [{ type: "text", text: "ok" }] }),
        msg({ role: "user", content: summary }),
      ]),
    ).toEqual({ text: "real question", images: [] });
    expect(
      lastUserTurn([
        msg({ role: "user", content: [{ type: "text", text: report }] }),
        msg({ role: "user", content: summary }),
      ]),
    ).toBeUndefined();
  });
});

describe("messageImages", () => {
  it("extracts image blocks with data and mime type", () => {
    const message = msg({
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
        { type: "image", data: "xyz", mimeType: "image/jpeg" },
      ],
    });
    expect(messageImages(message)).toEqual([
      { data: "aGk=", mimeType: "image/png" },
      { data: "xyz", mimeType: "image/jpeg" },
    ]);
  });
  it("defaults a missing mime type to PNG and skips empty data", () => {
    const message = msg({
      role: "user",
      content: [{ type: "image", data: "aGk=" }, { type: "image", data: "" }, { type: "text", text: "x" }],
    });
    expect(messageImages(message)).toEqual([{ data: "aGk=", mimeType: "image/png" }]);
  });
  it("skips malformed image blocks", () => {
    const message = msg({
      role: "user",
      content: [
        { type: "image", data: 42, mimeType: "image/png" },
        { type: "image", data: "aGk=", mimeType: 7 },
        { type: "image" },
      ],
    });
    expect(messageImages(message)).toEqual([{ data: "aGk=", mimeType: "image/png" }]);
  });
  it("returns [] for string content or no images", () => {
    expect(messageImages(msg({ role: "user", content: "hello" }))).toEqual([]);
    expect(messageImages(msg({ role: "user", content: [{ type: "text", text: "hi" }] }))).toEqual([]);
  });
});

describe("failedLastTurnIndex", () => {
  const user = (text: string) => ({ role: "user", content: text, timestamp: 1 }) as unknown as AgentMessage;
  const reply = (stopReason: string, text = "") =>
    ({ role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason, timestamp: 2 }) as unknown as AgentMessage;
  const toolResult = { role: "toolResult", content: [], timestamp: 3 } as unknown as AgentMessage;

  it("returns the failed reply index after a plain user turn", () => {
    expect(failedLastTurnIndex([user("a"), reply("error")])).toBe(1);
    expect(failedLastTurnIndex([user("a"), reply("aborted")])).toBe(1);
    expect(failedLastTurnIndex([user("a"), reply("stop", "ok"), user("b"), reply("aborted")])).toBe(3);
  });

  it("returns the failed reply index after a tool result, keeping the user turn and tool result", () => {
    expect(failedLastTurnIndex([user("a"), reply("toolUse"), toolResult, reply("error")])).toBe(3);
    expect(failedLastTurnIndex([user("a"), reply("toolUse"), toolResult, reply("aborted")])).toBe(3);
  });

  it("returns the transcript length when the last user turn ends in tool results", () => {
    expect(failedLastTurnIndex([user("a"), reply("toolUse"), toolResult])).toBe(3);
    expect(failedLastTurnIndex([user("a"), reply("toolUse"), toolResult, toolResult])).toBe(4);
  });

  it("does not treat a tool result without an assistant tool call as a stopped turn", () => {
    expect(failedLastTurnIndex([user("a"), toolResult])).toBeUndefined();
  });

  it("returns the first failed reply of a trailing failed run", () => {
    expect(failedLastTurnIndex([user("a"), reply("error"), reply("error", "partial")])).toBe(1);
  });

  it("keeps answered turns, turns without a failure, and turns with no reply", () => {
    expect(failedLastTurnIndex([user("a"), reply("stop", "ok")])).toBeUndefined();
    expect(failedLastTurnIndex([user("a"), reply("toolUse"), toolResult, reply("stop", "ok")])).toBeUndefined();
    expect(failedLastTurnIndex([user("a")])).toBeUndefined();
    expect(failedLastTurnIndex([reply("error")])).toBeUndefined();
    expect(failedLastTurnIndex([])).toBeUndefined();
    expect(isRetryTarget([user("a"), reply("error")], 1)).toBe(true);
    expect(isRetryTarget([user("a"), reply("error")], 0)).toBe(false);
    // A stopped tool batch binds Ask again to its owning assistant toolUse call.
    const stoppedBatch = [user("a"), reply("toolUse"), toolResult];
    expect(failedLastTurnIndex(stoppedBatch)).toBe(3);
    expect(isRetryTarget(stoppedBatch, 1)).toBe(true);
    expect(isRetryTarget(stoppedBatch, 0)).toBe(false);
  });

  it("RW-11 / CH-140-1: a successful last answer is a target; an older answer never is", () => {
    const done = [user("a"), reply("stop")];
    expect(isRetryTarget(done, 1)).toBe(true);
    // A failed turn followed by a good one: the old error panel must not re-run the newest prompt.
    const later = [user("a"), reply("error"), user("b"), reply("stop")];
    expect(isRetryTarget(later, 1)).toBe(false);
    expect(isRetryTarget(later, 3)).toBe(true);
    // The lead tool-call segment of a failed turn re-runs that turn (review note).
    const failedAfterTool = [user("a"), reply("toolUse"), toolResult, reply("error")];
    expect(isRetryTarget(failedAfterTool, 1)).toBe(true);
  });
});
