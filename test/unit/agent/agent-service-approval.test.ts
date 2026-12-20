import { describe, expect, it } from "vitest";
import { type AssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { type StreamFn } from "@earendil-works/pi-agent-core";
import { STOPPED_APPROVAL_REASON } from "../../../src/agent/tool-call-controller";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { scriptedStreamFn, makeService, vaultBackedApp } from "../../support/agent-service-harness";

describe("AgentService", () => {
  it("sends a denial result back to the model when the user declines a tool call", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "note.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Understood, I won't write it." }], stopReason: "stop" },
    ]);
    const { service } = makeService(streamFn, async () => ({ approved: false, remember: false }));
    await service.sendPrompt("Create note.md");

    const messages = service.getMessages();
    const toolResult = messages.find((message) => message.role === "toolResult") as
      | { role: "toolResult"; isError: boolean; content: Array<{ type: string; text?: string }> }
      | undefined;
    expect(toolResult).toBeDefined();
    expect(toolResult?.isError).toBe(true);
    const resultText = (toolResult?.content ?? []).map((block) => block.text ?? "").join("");
    expect(resultText).toMatch(/declined/i);
    // The model received the denial and produced a follow-up turn.
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(2);
  });

  it("does not execute prepared sibling tool calls after the user stops a batch", async () => {
    const streamFn = scriptedStreamFn([
      {
        content: [
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "Other/first.md" } },
          { type: "toolCall", id: "call-2", name: "read", arguments: { path: "Other/second.md" } },
        ],
        stopReason: "toolUse",
      },
      { content: [{ type: "text", text: "follow-up turn must not run" }], stopReason: "stop" },
    ]);
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Other");
    await vault.create("Other/first.md", "first file body");
    await vault.create("Other/second.md", "second file body");
    let confirmCalls = 0;
    const { service, settings, setMode } = makeService(
      streamFn,
      async () => {
        confirmCalls += 1;
        if (confirmCalls === 1) return { approved: true, remember: false };
        return { approved: false, remember: false, reason: STOPPED_APPROVAL_REASON, stopped: true };
      },
      app,
    );
    // An explicit per-tool ask gates both reads, so the prepared siblings run in parallel.
    setMode("safe");
    settings.approval = { perTool: { read: "ask" } };

    await service.sendPrompt("read two files");

    expect(confirmCalls).toBe(2);
    const toolResults = service.getMessages().filter((message) => message.role === "toolResult");
    // pi records aborted results for prepared calls instead of dropping them;
    // neither sibling may carry a successful read payload.
    expect(toolResults).toHaveLength(2);
    for (const result of toolResults) {
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain("Operation aborted");
      expect(JSON.stringify(result)).not.toContain("first file body");
    }
    expect(service.getMessages().filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it("SON-5: drops a preview left behind when the approval gate throws", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "a.md", content: "one" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Could not write." }], stopReason: "stop" },
    ]);
    const { app, vault } = vaultBackedApp();
    await vault.create("a.md", "old a");
    const { service, settings, setMode } = makeService(
      streamFn,
      async () => {
        throw new Error("approval audit failed");
      },
      app,
    );
    setMode("safe");
    settings.approval = { perTool: { write: "ask" } };
    const previews = (service as unknown as { sessionState: { writePreviews: Map<string, string | null> } }).sessionState.writePreviews;

    await service.sendPrompt("write a file");

    expect(previews.size).toBe(0);
  });

  it("loop guard soft-stops after 4 identical scripted tool batches and appends a plain-text message", async () => {
    const toolTurn: { content: AssistantMessage["content"]; stopReason: "stop" | "toolUse" } = {
      content: [{ type: "toolCall", id: "call-loop", name: "write", arguments: { path: "loop.md", content: "x" } }],
      stopReason: "toolUse",
    };
    // The 5th scripted turn ("final answer") must never be requested: the guard
    // stops the run after the 4th identical batch.
    const streamFn = scriptedStreamFn([
      toolTurn,
      toolTurn,
      toolTurn,
      toolTurn,
      { content: [{ type: "text", text: "final answer" }], stopReason: "stop" },
    ]);
    const { service, settings, adapter } = makeService(streamFn, async () => ({ approved: true, remember: false }));
    // Per-tool deny blocks every scripted write without an approval card; the denial
    // text is identical each time, so the batches hash identically.
    settings.approval = { perTool: { write: "deny" } };
    await service.sendPrompt("Loop please");

    const assistants = service.getMessages().filter((message) => message.role === "assistant");
    // 4 scripted tool turns + loop-guard note appended to live context so retry sees why it stopped.
    expect(assistants).toHaveLength(5);
    expect(JSON.stringify(assistants[4].content)).toMatch(/Loop guard.*write/);
    // The scripted 5th turn was never consumed — the run ended at the guard.
    expect(
      service.getMessages().some((message) => "content" in message && JSON.stringify(message.content).includes("final answer")),
    ).toBe(false);
    // The guard message is persisted with the session and survives reload.
    const entries = parseSessionEntries(await adapter.read(service.getSessionInfo()?.path ?? ""));
    const assistantMessages = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message)
      .filter((message) => message.role === "assistant")
      .map((message) => JSON.stringify(message.content));
    expect(assistantMessages).toHaveLength(5); // 4 scripted tool turns + loop-guard message
    expect(assistantMessages[4]).toMatch(/Loop guard/);
  });

  it("yolo mode auto-approves mutating tools, but an explicit per-tool deny still wins", async () => {
    const scripted = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "note.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Understood, write is off-limits." }], stopReason: "stop" },
    ]);
    const sentTools: string[][] = [];
    const streamFn = ((model, context, options) => {
      sentTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return scripted(model, context, options);
    }) as StreamFn;
    // YOLO forces mutating→allow, but the per-tool deny on `write` must override it:
    // the tool is not sent (#541), and a stray call never runs or prompts.
    const { service, settings, setMode } = makeService(streamFn, async () => ({ approved: true, remember: false }));
    setMode("yolo");
    settings.approval = { perTool: { write: "deny" } };
    await service.sendPrompt("Create note.md");

    expect(sentTools[0]).not.toContain("write");
    expect(sentTools[0]).toContain("edit");
    const toolResult = service.getMessages().find((message) => message.role === "toolResult") as
      | { role: "toolResult"; isError: boolean }
      | undefined;
    expect(toolResult?.isError).toBe(true);
    expect(service.getMessages().filter((message) => message.role === "assistant")).toHaveLength(2);
  });

  it("safe mode asks before a mutating tool call", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "Other/x.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Ok, leaving it." }], stopReason: "stop" },
    ]);
    let confirmCalls = 0;
    const { service, settings, setMode } = makeService(streamFn, async () => {
      confirmCalls += 1;
      return { approved: false, remember: false };
    });
    setMode("safe");
    settings.approval = { perTool: {} };
    await service.sendPrompt("write a note");
    expect(confirmCalls).toBe(1);
  });

  it("safe mode runs read-only tools without approval", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "Other/x.md" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Ok." }], stopReason: "stop" },
    ]);
    let confirmCalls = 0;
    const { service, setMode } = makeService(streamFn, async () => {
      confirmCalls += 1;
      return { approved: false, remember: false };
    });
    setMode("safe");
    await service.sendPrompt("read a note");
    expect(confirmCalls).toBe(0);
  });

});
