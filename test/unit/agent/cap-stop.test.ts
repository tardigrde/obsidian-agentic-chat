import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { CapStopGate } from "../../../src/agent/cap-stop";

const assistant = (ids: string[], extra: Record<string, unknown> = {}): AgentMessage =>
  ({ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })), ...extra }) as unknown as AgentMessage;
const result = (toolCallId: string): AgentMessage => ({ role: "toolResult", toolCallId, content: [] }) as unknown as AgentMessage;

/** The error text of a reply after the gate saw it end. */
const textAfter = (gate: CapStopGate, message: AgentMessage): string | undefined => {
  gate.noteEvent({ type: "message_end", message } as AgentEvent);
  return (message as { errorMessage?: string }).errorMessage;
};

describe("CapStopGate", () => {
  it("waits for every tool result of the last reply before an abort is allowed", () => {
    const gate = new CapStopGate();
    gate.noteMessageEnd(assistant(["a", "b"]));
    expect(gate.canStopNow()).toBe(false);
    gate.noteMessageEnd(result("a"));
    expect(gate.canStopNow()).toBe(false);
    gate.noteMessageEnd(result("b"));
    expect(gate.canStopNow()).toBe(true);
  });

  it("a tool result that never came cannot block the stop at the next model call", () => {
    const gate = new CapStopGate();
    gate.noteMessageEnd(assistant(["a", "b"]));
    gate.noteMessageEnd(result("a"));
    expect(gate.canStopNow()).toBe(false);
    expect(typeof gate.noteTurnStart).toBe("function");
    gate.noteTurnStart();
    expect(gate.canStopNow()).toBe(true);
  });

  it("a reply with no tool calls can be stopped at once", () => {
    const gate = new CapStopGate();
    gate.noteMessageEnd(assistant([]));
    expect(gate.canStopNow()).toBe(true);
  });

  it("drops the raw abort text of the cut request, only after a cap stop", () => {
    const gate = new CapStopGate();
    const cut = () => assistant([], { stopReason: "aborted", errorMessage: "Failed to execute 'throwIfAborted'" });
    // A user Stop (no cap): the text stays as it was.
    expect(textAfter(gate, cut())).toBe("Failed to execute 'throwIfAborted'");
    gate.markStopped();
    expect(textAfter(gate, cut())).toBeUndefined();
    // A real model error is never hidden.
    expect(textAfter(gate, assistant([], { stopReason: "error", errorMessage: "503" }))).toBe("503");
  });

  it("announces once per turn, and a new turn starts clean", () => {
    const gate = new CapStopGate();
    expect(gate.announceOnce("cap")).toBe(true);
    expect(gate.announceOnce("cap")).toBe(false);
    gate.markStopped();
    gate.noteMessageEnd(assistant(["a"]));
    gate.reset();
    expect(gate.announceOnce("cap")).toBe(true);
    expect(gate.canStopNow()).toBe(true);
  });

  it("a reply that the closing chat cut says that the chat was closed; a finished or failed one keeps its text", () => {
    const gate = new CapStopGate();
    gate.markClosing();
    expect(textAfter(gate, assistant([], { stopReason: "aborted", errorMessage: "Request aborted" }))).toBe("Stopped: this chat was closed while it worked.");
    expect(textAfter(gate, assistant([], { stopReason: "error", errorMessage: "503" }))).toBe("503");
    expect(textAfter(gate, assistant([], { stopReason: "stop" }))).toBeUndefined();
  });

  it("names why a turn did not finish, and nothing for a finished one", () => {
    const end = (message: AgentMessage): AgentEvent => ({ type: "agent_end", messages: [message] }) as AgentEvent;
    const cut = end(assistant([], { stopReason: "aborted" }));
    const gate = new CapStopGate();
    expect(gate.endedBy(end(assistant([], { stopReason: "stop" })))).toBeUndefined();
    expect(gate.endedBy(end(assistant([], { stopReason: "error", errorMessage: "503" })))).toEqual({ cause: "error", message: "503" });
    expect(gate.endedBy(cut)).toEqual({ cause: "stopped" });
    // Stop during a tool call: its result is the last message.
    const result = (text: string) => end({ role: "toolResult", toolCallId: "1", content: [{ type: "text", text }] } as unknown as AgentMessage);
    expect(gate.endedBy(result("Operation aborted"))).toEqual({ cause: "stopped" });
    expect(gate.endedBy(result("Wrote the note."))).toBeUndefined();
    gate.announceOnce("Spend cap of $1 reached");
    expect(gate.endedBy(cut)).toEqual({ cause: "spend_cap", message: "Spend cap of $1 reached" });
    gate.reset();
    gate.markClosing();
    expect(gate.endedBy(cut)).toEqual({ cause: "chat_closed" });
  });
});
