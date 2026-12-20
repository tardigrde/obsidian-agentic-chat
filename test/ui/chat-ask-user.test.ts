import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn, replayToolCallTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/** The inline ask_user card, driven by a real ask_user tool call. */

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
});

async function askFolder(): Promise<void> {
  ui = await mountChatView({
    turns: [
      replayToolCallTurn("call-1", "ask_user", { question: "Which folder should I use?", choices: ["Notes", "Archive"] }),
      replayTextTurn("Using the folder you chose."),
    ],
  });
  await ui.send("file this note");
  await settle();
}

describe("ask_user card", () => {
  it("shows the question and choices, and a choice answers and removes the card", async () => {
    await askFolder();
    expect(ui.$(".agentic-chat-ask-question")?.textContent).toBe("Which folder should I use?");
    expect(ui.$$(".agentic-chat-ask-choice").map((el) => el.textContent)).toEqual(["Notes", "Archive"]);

    ui.$$<HTMLButtonElement>(".agentic-chat-ask-choice")[1].click();
    await ui.idle();
    expect(ui.$(".agentic-chat-ask-user")).toBeNull();
    expect(ui.calls()).toBe(2);
    expect(ui.$(".agentic-chat-assistant:last-child .agentic-chat-text")?.textContent).toContain("Using the folder you chose.");
  });

  it("U3 #15: the answered question stays after the text written before it", async () => {
    ui = await mountChatView({
      turns: [
        {
          stopReason: "toolUse",
          content: [
            { type: "text", text: "TEXT-BEFORE-ASK let me check." },
            { type: "toolCall", id: "call-1", name: "ask_user", arguments: { question: "Which plan?", choices: ["Plan A", "Plan B"] } },
          ],
        },
        replayTextTurn("TEXT-AFTER-ASK done."),
      ],
    });
    await ui.send("ask me");
    await settle();
    ui.$$<HTMLButtonElement>(".agentic-chat-ask-choice")[0].click();
    await ui.idle();

    const items = Array.from(ui.$('[data-ac="messages"]')?.children ?? []);
    const before = items.findIndex((el) => el.textContent?.includes("TEXT-BEFORE-ASK"));
    const record = items.findIndex((el) => el.getAttribute("data-ac") === "ask-record");
    const after = items.findIndex((el) => el.textContent?.includes("TEXT-AFTER-ASK"));
    expect(before).toBeGreaterThanOrEqual(0);
    expect(record).toBe(before + 1);
    expect(after).toBeGreaterThan(record);
    expect(items[record].textContent).toContain("Which plan?");
    expect(items[record].textContent).toContain("Plan A");
  });

  it("answered ask record sits before the text after the call, not after it", async () => {
    ui = await mountChatView();
    ui.emit({ type: "agent_start" });
    ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    ui.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "LEAD-TEXT let me check." },
          { type: "toolCall", id: "call-1", name: "ask_user", arguments: { question: "Which plan?", choices: ["Plan A"] } },
          { type: "text", text: "TEXT-AFTER-CALL noted." },
        ],
      },
    });
    ui.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "ask_user", args: { question: "Which plan?", choices: ["Plan A"] } });
    ui.emit({
      type: "tool_execution_end",
      toolCallId: "call-1",
      isError: false,
      result: {
        content: [{ type: "text", text: "User answered: Plan A" }],
        details: { kind: "ask_user", status: "answered", question: "Which plan?", choices: ["Plan A"], answer: "Plan A" },
      },
    });
    ui.emit({ type: "agent_end" });
    await settle();

    const items = Array.from(ui.$('[data-ac="messages"]')?.children ?? []);
    const lead = items.findIndex((el) => el.textContent?.includes("LEAD-TEXT"));
    const record = items.findIndex((el) => el.getAttribute("data-ac") === "ask-record");
    const after = items.findIndex((el) => el.textContent?.includes("TEXT-AFTER-CALL"));
    expect(lead).toBeGreaterThanOrEqual(0);
    expect(record).toBeGreaterThan(lead);
    expect(after).toBeGreaterThanOrEqual(0);
    expect(record).toBeLessThan(after);
  });

  it("A02-M34: an empty answer tells the user to write one", async () => {
    await askFolder();
    ui.$<HTMLButtonElement>(".agentic-chat-ask-submit")?.click();
    await settle();
    expect(ui.$(".agentic-chat-ask-user")).not.toBeNull();
    expect(ui.$(".agentic-chat-ask-state")?.textContent).toBe("Write an answer first.");
  });

  it("Ctrl+Enter sends a typed answer; an empty answer is not sent", async () => {
    await askFolder();
    const input = ui.$<HTMLTextAreaElement>(".agentic-chat-ask-input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, cancelable: true }));
    await settle();
    expect(ui.$(".agentic-chat-ask-user")).not.toBeNull();

    input.value = "Projects/2026";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, cancelable: true }));
    await ui.idle();
    expect(ui.$(".agentic-chat-ask-user")).toBeNull();
    expect(ui.calls()).toBe(2);
  });

  it("Stop cancels the question and the turn", async () => {
    await askFolder();
    ui.$<HTMLButtonElement>(".agentic-chat-stop")?.click();
    await ui.idle();
    expect(ui.$(".agentic-chat-ask-state")?.textContent).toBe("Question cancelled.");
    expect(ui.$<HTMLTextAreaElement>(".agentic-chat-ask-input")?.disabled).toBe(true);
    // pi may open one more stream with the aborted signal; it ends at once with no text.
    expect(ui.root.textContent).not.toContain("Using the folder you chose.");
    expect(ui.$<HTMLButtonElement>('[data-ac="send"]')?.getAttribute("data-ac-state")).toBe("send");
  });
});
