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
