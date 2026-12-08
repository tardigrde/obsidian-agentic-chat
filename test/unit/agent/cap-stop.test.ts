import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { CapStopGate } from "../../../src/agent/cap-stop";

const assistant = (ids: string[], extra: Record<string, unknown> = {}): AgentMessage =>
  ({ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })), ...extra }) as unknown as AgentMessage;
const result = (toolCallId: string): AgentMessage => ({ role: "toolResult", toolCallId, content: [] }) as unknown as AgentMessage;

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
    expect(gate.stripAbortError(cut())).toBe(false);
    gate.markStopped();
    const message = cut();
    expect(gate.stripAbortError(message)).toBe(true);
    expect((message as { errorMessage?: string }).errorMessage).toBeUndefined();
    // A real model error is never hidden.
    expect(gate.stripAbortError(assistant([], { stopReason: "error", errorMessage: "503" }))).toBe(false);
  });

  it("announces once per turn, and a new turn starts clean", () => {
    const gate = new CapStopGate();
    expect(gate.announceOnce()).toBe(true);
    expect(gate.announceOnce()).toBe(false);
    gate.markStopped();
    gate.noteMessageEnd(assistant(["a"]));
    gate.reset();
    expect(gate.announceOnce()).toBe(true);
    expect(gate.canStopNow()).toBe(true);
  });
});
