import { describe, expect, it } from "vitest";
import * as chatTabState from "../../../src/ui/chat-tab-state";
import { freshChatTabState, resetChatTabState, stagePromptContext } from "../../../src/ui/chat-tab-state";

describe("freshChatTabState", () => {
  it("creates the default per-tab UI state", () => {
    const state = freshChatTabState();
    expect(state).toMatchObject({
      attachments: [],
      draft: "",
      queuedPromptArmed: false,
      notifiedCost: false,
      lastCompactionCount: 0,
      lastSentPrompt: null,
      lastSentDisplay: null,
    });
    expect(state.history.entries()).toEqual([]);
  });

  it("does not share mutable collections across tabs", () => {
    const first = freshChatTabState();
    const second = freshChatTabState();

    first.attachments.push("A.md");
    first.history.record("hello");
    first.notifiedContext.add(0.75);

    expect(second.attachments).toEqual([]);
    expect(second.history.entries()).toEqual([]);
    expect([...second.notifiedContext]).toEqual([]);
  });
});

describe("resetChatTabState", () => {
  it("resets only the selected parts and keeps the sent history", () => {
    const state = freshChatTabState();
    state.attachments.push("A.md");
    state.lastSentPrompt = "context\n\nhello";
    state.lastSentDisplay = "hello";
    state.history.record("hello");

    resetChatTabState(state, { attachments: true, lastSent: true, history: true });

    expect(state.attachments).toEqual([]);
    expect(state.lastSentPrompt).toBeNull();
    expect(state.lastSentDisplay).toBeNull();
    expect(state.history.entries()).toEqual(["hello"]);
  });
});

describe("stagePromptContext", () => {
  it("captures the attachments and active note at send time, not after a reset", () => {
    const state = freshChatTabState();
    state.attachments.push("A.md");
    const staged = stagePromptContext(state, "Active.md");

    // A session reset mid-send clears the tab's attachments.
    resetChatTabState(state, { attachments: true });

    expect(staged.attachments).toEqual(["A.md"]);
    expect(staged.autoPath).toBe("Active.md");
  });
});


describe("sentHistoryFromMessages (A01-M29)", () => {
  it("seeds ArrowUp history with typed prompts, skipping reports, summaries and context preambles", () => {
    const context = '<context>\nContents of note "A.md":\n\nbody\n</context>\n\nhello there';
    const messages = [
      { role: "user", content: [{ type: "text", text: context }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
      { role: "user", content: '<subagent_report id="c1" agent="x" status="done" call="t1">\nx\n</subagent_report>', timestamp: 3 },
      { role: "user", content: "second question", timestamp: 4 },
    ] as never;
    const sentHistory = (chatTabState as unknown as { sentHistoryFromMessages?: (list: readonly unknown[]) => string[] }).sentHistoryFromMessages;
    expect(sentHistory?.(messages)).toEqual(["hello there", "second question"]);
  });

  it("skips synthetic skill and instruction prompts", () => {
    const messages = [
      { role: "user", content: '<skill name="writer" location="Skills/writer/SKILL.md">\nWrite well.\n</skill>', timestamp: 1 },
      { role: "user", content: '<skill name="writer" location="Skills/writer/SKILL.md">\nWrite well.\n</skill>\n\nmake it shorter', timestamp: 2 },
      { role: "user", content: "Curate this vault's standing-instructions file for the agentic-chat agent.", timestamp: 3 },
      { role: "user", content: "Persist this user-provided standing instruction for future agentic-chat turns.", timestamp: 4 },
      { role: "user", content: "plain question", timestamp: 5 },
    ] as never;
    const sentHistory = (chatTabState as unknown as { sentHistoryFromMessages?: (list: readonly unknown[]) => string[] }).sentHistoryFromMessages;
    expect(sentHistory?.(messages)).toEqual(["make it shorter", "plain question"]);
  });

  it("keeps only the words after the LAST closing tag when a skill body holds a closing-tag line", () => {
    const messages = [
      { role: "user", content: '<skill name="writer" location="Skills/writer/SKILL.md">\nA body that quotes a tag:\n</skill>\nand goes on.\n</skill>\n\nmake it shorter', timestamp: 1 },
    ] as never;
    const sentHistory = (chatTabState as unknown as { sentHistoryFromMessages?: (list: readonly unknown[]) => string[] }).sentHistoryFromMessages;
    expect(sentHistory?.(messages)).toEqual(["make it shorter"]);
  });
});
