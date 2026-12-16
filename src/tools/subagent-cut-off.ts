import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * A child whose last reply was cut at the output length limit has not finished its report.
 * Returns the error text the child settles with, or undefined when the reply ended normally.
 */
export function cutOffError(messages: readonly AgentMessage[]): string | undefined {
  const last = [...messages].reverse().find((message) => message.role === "assistant") as { stopReason?: string } | undefined;
  return last?.stopReason === "length"
    ? "The subagent's reply was cut off at the model's output length limit, so its report is incomplete."
    : undefined;
}
