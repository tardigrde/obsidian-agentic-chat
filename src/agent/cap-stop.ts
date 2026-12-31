import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ActionAuditTurnStop } from "./action-audit-types";
import { isDeniedOrStoppedResult } from "./denied-results";
import { messageText } from "./message-content";

export const CHAT_CLOSED_MESSAGE = "Stopped: this chat was closed while it worked.";
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/**
 * When a spend cap is reached after a model reply that asked for tools, the
 * tools still run: they cost no model tokens, their results belong in the
 * transcript and in the agent's history. The turn stops at the next model
 * call instead (2026-12-06: an abort in the middle of a tool batch left one
 * "Operation aborted" row and tool calls without results).
 *
 * This keeps the bookkeeping: which tool calls of the last reply still wait
 * for a result, and whether the turn was stopped by the cap, so the raw abort
 * error of the cut model request is not shown next to the cap message. It also
 * knows when the chat closes during a turn, and gives the reason a turn ended.
 */
export class CapStopGate {
  private readonly pending = new Set<string>();
  /** This turn: under the cap, then over it (message shown, its tools still run), then aborted. */
  private phase: "under" | "announced" | "stopped" = "under";
  private capMessage = "";
  private closing = false;

  /** Feed every agent event, before the message is saved: this may change the error text of a cut reply. */
  noteEvent(event: AgentEvent): void {
    if (event.type === "agent_start") this.reset();
    if (event.type === "turn_start") this.noteTurnStart();
    if (event.type !== "message_end") return;
    this.noteMessageEnd(event.message);
    this.explainAbort(event.message);
  }

  /** The chat closes now: a reply that this cuts says so, not "Request aborted". */
  markClosing(): void {
    this.closing = true;
  }

  /** Why the turn of this `agent_end` did not finish; undefined when it did. */
  endedBy(event: AgentEvent): ActionAuditTurnStop | undefined {
    if (event.type !== "agent_end") return undefined;
    if (this.phase === "stopped" || (this.phase === "announced" && !this.closing)) return { cause: "spend_cap", message: this.capMessage };
    const last = event.messages.at(-1);
    // Stop during a tool call: the turn ends on that call's result, with no reply after it.
    if (last?.role === "toolResult" && (this.closing || isDeniedOrStoppedResult(messageText(last)))) return { cause: this.closing ? "chat_closed" : "stopped" };
    if (last?.role !== "assistant") return undefined;
    if (last.stopReason === "error") return { cause: "error", message: last.errorMessage };
    if (last.stopReason !== "aborted") return undefined;
    return { cause: this.closing ? "chat_closed" : "stopped" };
  }

  /**
   * The messages of a finished run, for the session file. A chat that closes while a
   * tool or its card waits ends on that call's result, and no reply is left to say
   * why. An empty reply is added, as the one a cut model request leaves: the chat
   * then shows the reason and Retry when it opens again.
   */
  withClosingReply(messages: AgentMessage[]): AgentMessage[] {
    const owner = [...messages].reverse().find((message) => message.role === "assistant");
    if (!this.closing || this.phase === "stopped" || !owner || messages.at(-1)?.role !== "toolResult") return messages;
    return [...messages, { ...owner, content: [], usage: NO_USAGE, stopReason: "aborted", errorMessage: CHAT_CLOSED_MESSAGE, timestamp: Date.now() }];
  }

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
  announceOnce(message: string): boolean {
    if (this.phase !== "under") return false;
    this.phase = "announced";
    this.capMessage = message;
    return true;
  }

  /**
   * The model request the cap cut ends as an aborted reply whose error text is
   * the raw `throwIfAborted` message. Drop it: the cap message is the one error.
   * A reply that the closing chat cut gets the reason instead.
   */
  private explainAbort(message: AgentMessage): void {
    if (message.role !== "assistant" || message.stopReason !== "aborted") return;
    if (this.phase === "stopped") delete (message as { errorMessage?: string }).errorMessage;
    else if (this.closing) message.errorMessage = CHAT_CLOSED_MESSAGE;
  }

  /** A new turn starts clean. */
  reset(): void {
    this.pending.clear();
    this.phase = "under";
    this.closing = false;
  }
}
