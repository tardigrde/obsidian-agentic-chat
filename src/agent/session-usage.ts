import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { getCompactedUsage } from "./compaction";
import { addUsage, emptyUsage, fromChildUsage, sumAssistantUsage, type ChildUsage } from "./usage";
import { messageText, parseSubagentReport } from "./subagent-reports";

/**
 * Usage of the subagent dispatches recorded in the transcript: each dispatch's
 * tool result keeps its children's usage, so the cost survives a reload
 * (U4 #8). Returns the ids of the dispatches it counted.
 */
export function sumSubagentResultUsage(messages: readonly AgentMessage[]): { usage: Usage; dispatchIds: Set<string> } {
  const usage = emptyUsage();
  const dispatchIds = new Set<string>();
  for (const message of messages) {
    // U5 #1: a background child's usage lands with its report, after the dispatch result.
    if (message.role === "user") {
      const report = parseSubagentReport(messageText(message));
      if (report?.usage) addUsage(usage, subagentDetailsUsage({ kind: "subagent", children: [{ usage: report.usage }] }) ?? emptyUsage());
      continue;
    }
    if (message.role !== "toolResult") continue;
    const result = message as { toolCallId?: string; details?: unknown };
    const dispatch = subagentDetailsUsage(result.details);
    if (!dispatch) continue;
    if (result.toolCallId) dispatchIds.add(result.toolCallId);
    addUsage(usage, dispatch);
  }
  return { usage, dispatchIds };
}

/** The children's usage of one subagent dispatch's `details`, or undefined for any other tool. */
export function subagentDetailsUsage(details: unknown): Usage | undefined {
  const shaped = details as { kind?: string; children?: unknown } | undefined;
  if (shaped?.kind !== "subagent" || !Array.isArray(shaped.children)) return undefined;
  const usage = emptyUsage();
  for (const child of shaped.children as Array<{ usage?: Partial<ChildUsage> } | null>) {
    if (child?.usage) addUsage(usage, fromChildUsage(child.usage));
  }
  return usage;
}

/**
 * Total usage to carry onto a new summary: the assistant turns being dropped plus
 * any usage an earlier summary in the same slice already carried (iterative
 * compaction), so nothing is lost when the old summary is folded into the new one.
 */
export function collectDroppedUsage(messages: AgentMessage[]): Usage {
  const total = emptyUsage();
  const assistant = sumAssistantUsage(messages);
  if (assistant) addUsage(total, assistant);
  // Subagent dispatches folded into the summary keep their cost too (U4 #8).
  addUsage(total, sumSubagentResultUsage(messages).usage);
  for (const message of messages) {
    const carried = getCompactedUsage(message);
    if (carried) addUsage(total, carried);
    const rewound = rewoundUsage(message);
    if (rewound) addUsage(total, rewound);
  }
  return total;
}

/** Usage carried on a message from an earlier rewind, so billed spend never decreases. */
export function rewoundUsage(message: AgentMessage): Usage | undefined {
  const value = (message as { rewoundUsage?: unknown }).rewoundUsage;
  return value && typeof value === "object" ? (value as Usage) : undefined;
}

/** Field-wise usage still missing after `next` when `previous` was already billed. */
export function remainingUsage(previous: Usage, next: Usage): Usage {
  const out = emptyUsage();
  const diff = (a: number | undefined, b: number | undefined): number => {
    const left = typeof a === "number" && Number.isFinite(a) ? a : 0;
    const right = typeof b === "number" && Number.isFinite(b) ? b : 0;
    return Math.max(0, left - right);
  };
  out.input = diff(previous.input, next.input);
  out.output = diff(previous.output, next.output);
  out.cacheRead = diff(previous.cacheRead, next.cacheRead);
  out.cacheWrite = diff(previous.cacheWrite, next.cacheWrite);
  out.totalTokens = diff(previous.totalTokens, next.totalTokens);
  if (Number.isFinite(previous.reasoning) || Number.isFinite(next.reasoning)) {
    out.reasoning = diff(previous.reasoning, next.reasoning);
  }
  out.cost.total = diff(previous.cost?.total, next.cost?.total);
  out.cost.input = diff(previous.cost?.input, next.cost?.input);
  out.cost.output = diff(previous.cost?.output, next.cost?.output);
  out.cost.cacheRead = diff(previous.cost?.cacheRead, next.cost?.cacheRead);
  out.cost.cacheWrite = diff(previous.cost?.cacheWrite, next.cost?.cacheWrite);
  return out;
}

export function hasUsage(usage: Usage): boolean {
  return (
    (usage.totalTokens ?? 0) > 0 ||
    (usage.cost?.total ?? 0) > 0 ||
    (usage.input ?? 0) > 0 ||
    (usage.output ?? 0) > 0 ||
    (usage.cacheRead ?? 0) > 0 ||
    (usage.cacheWrite ?? 0) > 0
  );
}

/**
 * Sum all token/cost usage that belongs to a visible session transcript: the
 * parent's model calls, the subagent dispatches saved in it, usage carried by
 * compaction summaries, and `childUsage` of dispatches still running (not yet
 * in the transcript).
 */
export function sumSessionUsage(messages: AgentMessage[], childUsage: Usage = emptyUsage()): Usage {
  const total = emptyUsage();
  const assistant = sumAssistantUsage(messages);
  if (assistant) addUsage(total, assistant);
  addUsage(total, sumSubagentResultUsage(messages).usage);
  addUsage(total, childUsage);
  for (const message of messages) {
    const compacted = getCompactedUsage(message);
    if (compacted) addUsage(total, compacted);
    const rewound = rewoundUsage(message);
    if (rewound) addUsage(total, rewound);
  }
  return total;
}
