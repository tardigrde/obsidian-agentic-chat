import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * A child agent's usage as it is stored: on the dispatch result's children, in a
 * report header, and in a stopped-child problem. One shape for all three (#627).
 */
export interface ChildUsage {
  input: number;
  output: number;
  totalTokens: number;
  costUsd: number;
  /** A subset of `output`; absent when the provider did not report it. */
  reasoning?: number;
}

const finite = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** The stored shape of a child's summed usage. */
export function toChildUsage(usage: Usage): ChildUsage {
  return {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    totalTokens: usage.totalTokens ?? 0,
    costUsd: usage.cost?.total ?? 0,
    ...(Number.isFinite(usage.reasoning) ? { reasoning: usage.reasoning } : {}),
  };
}

/** A stored child usage back as `Usage`; a missing or malformed number counts as 0, reasoning stays unknown. */
export function fromChildUsage(child: Partial<ChildUsage>): Usage {
  const usage = emptyUsage();
  usage.input = finite(child.input);
  usage.output = finite(child.output);
  usage.totalTokens = finite(child.totalTokens);
  usage.cost.total = finite(child.costUsd);
  if (Number.isFinite(child.reasoning)) usage.reasoning = child.reasoning;
  return usage;
}

/**
 * Add `from` into `into` field-by-field. Local providers may omit cost
 * entirely. Stored JSONL is not validated, so only a finite number counts:
 * a string or non-finite field is 0, never text or NaN in the total.
 */
export function addUsage(into: Usage, from: Usage): void {
  into.input += finite(from.input);
  into.output += finite(from.output);
  into.cacheRead += finite(from.cacheRead);
  into.cacheWrite += finite(from.cacheWrite);
  into.totalTokens += finite(from.totalTokens);
  // A subset of `output`, reported by some providers only: stays unknown until one reports it.
  if (Number.isFinite(from.reasoning)) into.reasoning = (into.reasoning ?? 0) + (from.reasoning as number);
  if (from.cost) {
    into.cost.input += finite(from.cost.input);
    into.cost.output += finite(from.cost.output);
    into.cost.cacheRead += finite(from.cost.cacheRead);
    into.cost.cacheWrite += finite(from.cost.cacheWrite);
    into.cost.total += finite(from.cost.total);
  }
}

/**
 * Sum token usage across every assistant message in a transcript. Returns
 * undefined when no assistant message carries usage (e.g. a child that errored
 * before its first turn), so callers can skip accounting noise.
 */
export function sumAssistantUsage(messages: AgentMessage[]): Usage | undefined {
  let found = false;
  const total = emptyUsage();
  for (const message of messages) {
    if (message.role === "assistant" && message.usage) {
      addUsage(total, message.usage);
      found = true;
    }
  }
  return found ? total : undefined;
}
