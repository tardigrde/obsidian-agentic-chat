import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { childLoopNotice } from "../agent/loop-guard";

/**
 * A child that did not finish its report: the loop guard ended its run, or its last reply was cut at
 * the output length limit. Returns the error text the child settles with, or undefined for a normal end.
 */
export function childEndedEarlyError(child: object, messages: readonly AgentMessage[]): string | undefined {
  const notice = childLoopNotice(child);
  if (notice) return notice;
  const last = [...messages].reverse().find((message) => message.role === "assistant") as { stopReason?: string } | undefined;
  return last?.stopReason === "length"
    ? "The subagent's reply was cut off at the model's output length limit, so its report is incomplete."
    : undefined;
}

/**
 * The text of the last assistant message that wrote any. A final message with
 * tool calls only (or an empty one) must not hide the report written before it.
 */
export function lastAssistantText(messages: AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter((block): block is { type: "text"; text: string } => block?.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
}

/** What follows a settled child's report: how to go on with it, and that its source list is cut. */
export function followUpNote(child: { status: string; sourcesCut?: boolean }, childId: string, maxSources: number): string {
  if (child.status === "aborted") return "";
  const cut = child.sourcesCut ? `\n\n[This subagent read more files than are listed: only the first ${maxSources} are cited as sources.]` : "";
  const resume = `\n\n[To follow up with this subagent, call subagent with {action: "continue", id: "${childId}", task}.]`;
  return cut + resume;
}
