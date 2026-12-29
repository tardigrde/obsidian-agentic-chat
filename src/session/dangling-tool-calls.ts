import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** The result a call reads as when the saved chat holds none. */
export const UNFINISHED_CALL_TEXT = "Tool call did not finish before the conversation was interrupted. No result was saved.";

/** A result made on load, not one the session holds. */
export function isHealedResult(message: AgentMessage): boolean {
  if (message.role !== "toolResult" || !message.isError || !Array.isArray(message.content)) return false;
  const [block] = message.content;
  return block?.type === "text" && block.text === UNFINISHED_CALL_TEXT;
}

/**
 * A hard crash during a tool leaves the assistant toolCall persisted with no
 * toolResult. Every later provider request would carry an unanswered call, so
 * loading the transcript answers each open call with an error result.
 */
export function healDanglingToolCalls(messages: AgentMessage[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  let pending: Array<{ id: string; name: string }> = [];
  let timestamp = 0;
  const flush = (): void => {
    for (const call of pending) {
      const content = [{ type: "text" as const, text: UNFINISHED_CALL_TEXT }];
      out.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content,
        isError: true,
        timestamp,
      });
    }
    pending = [];
  };
  for (const message of messages) {
    if (message.role === "assistant") {
      flush();
      out.push(message);
      const calls = toolCallsOf(message);
      pending = calls;
      const ts = (message as { timestamp?: unknown }).timestamp;
      if (typeof ts === "number" && Number.isFinite(ts)) timestamp = ts;
      continue;
    }
    if (message.role === "toolResult" && pending.length > 0) {
      const callId = (message as { toolCallId?: unknown }).toolCallId;
      const index = pending.findIndex((call) => call.id === callId);
      if (index >= 0) {
        out.push(message);
        pending.splice(index, 1);
        continue;
      }
    }
    if (pending.length > 0) flush();
    out.push(message);
  }
  flush();
  return out;
}

function toolCallsOf(message: AgentMessage): Array<{ id: string; name: string }> {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  const calls: Array<{ id: string; name: string }> = [];
  for (const block of content as Array<{ type?: unknown; id?: unknown; name?: unknown }>) {
    if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id) continue;
    calls.push({ id: block.id, name: typeof block.name === "string" ? block.name : "" });
  }
  return calls;
}

