import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * When a spend cap is reached after a model reply that asked for tools, the
 * tools still run: they cost no model tokens, their results belong in the
 * transcript and in the agent's history. The turn stops at the next model
 * call instead (2026-12-06: an abort in the middle of a tool batch left one
 * "Operation aborted" row and tool calls without results).
 *
 * This keeps the bookkeeping: which tool calls of the last reply still wait
 * for a result, and whether the turn was stopped by the cap, so the raw abort
 * error of the cut model request is not shown next to the cap message.
 */
export class CapStopGate {
  private readonly pending = new Set<string>();
  /** This turn: under the cap, then over it (message shown, its tools still run), then aborted. */
  private phase: "under" | "announced" | "stopped" = "under";

  /** Feed every `message_end`: an assistant reply opens its tool calls, a tool result closes one. */
  noteMessageEnd(message: AgentMessage): void {
    if (message.role === "assistant") {
      this.pending.clear();
      for (const part of message.content) {
        if (part.type === "toolCall") this.pending.add(part.id);
      }
    } else if (message.role === "toolResult") {
      this.pending.delete(message.toolCallId);
    }
  }

  /** A new model call starts: no result of the last reply can still come, so none may block a stop. */
  noteTurnStart(): void {
    this.pending.clear();
  }

  /** True when no tool call of the last reply waits for a result: an abort now cuts nothing. */
  canStopNow(): boolean {
    return this.pending.size === 0;
  }

  markStopped(): void {
    this.phase = "stopped";
  }

  /** The cap message is shown once per turn, not at every message end. */
  announceOnce(): boolean {
    if (this.phase !== "under") return false;
    this.phase = "announced";
    return true;
  }

  /**
   * The model request the cap cut ends as an aborted reply whose error text is
   * the raw `throwIfAborted` message. Drop it: the cap message is the one error.
   * Returns true when it dropped the text.
   */
  stripAbortError(message: AgentMessage): boolean {
    if (this.phase !== "stopped" || message.role !== "assistant" || message.stopReason !== "aborted") return false;
    if (!message.errorMessage) return false;
    delete (message as { errorMessage?: string }).errorMessage;
    return true;
  }

  /** A new turn starts clean. */
  reset(): void {
    this.pending.clear();
    this.phase = "under";
  }
}
