import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { AgenticChatSettings } from "../settings-schema";
import { isPriceUnknown } from "./cost";
import { sumSessionUsage, sumSubagentResultUsage } from "./session-usage";
import { stoppedChildProblemKeys, stoppedChildrenUsage, type AgentProblem } from "./agent-problems";
import { collectCompactedChildRuns } from "./compaction";
import { parseSubagentReport, subagentRunKey } from "./subagent-reports";
import { messageText } from "./message-content";
import { fromChildUsage, type ChildUsage } from "./usage";
import { addUsage } from "./usage";
import {
  compactionCount,
  contextOverheadTokens,
  contextReadout,
  expectedOutputTokens,
  type ContextLoadParts,
  type ContextOverheadCounter,
  type ContextReadout,
} from "./readouts";

export interface AgentServiceReadoutInput {
  messages: AgentMessage[];
  model: Model<Api> | undefined;
  settings: AgenticChatSettings;
  systemPrompt: string;
  tools: readonly AgentTool[];
  subagentUsage: Usage;
}

type AgentContextReadoutInput = Pick<
  AgentServiceReadoutInput,
  "messages" | "model" | "settings" | "systemPrompt" | "tools"
> & { parts?: ContextLoadParts };
type AgentSessionUsageReadoutInput = Pick<AgentServiceReadoutInput, "messages" | "subagentUsage"> & {
  /** Usage a rewind to zero kept on the session header (SON-2). */
  carriedUsage?: Usage;
  problems?: readonly AgentProblem[];
  /** Reports waiting in the session queue: their spend counts before they enter the transcript (G7). */
  pendingReports?: readonly AgentMessage[];
  /** Persisted per-call child usage for a hard-killed run (A07-M7). */
  persistedSubagentUsage?: ReadonlyArray<{ toolCallId: string; childId: string; usage: Partial<ChildUsage> }>;
  /** Child ids still tracked live (their live usage already covers their persisted records). */
  liveChildIds?: ReadonlySet<string>;
  /** Billed summary calls whose compaction pass was discarded (#669). */
  persistedCompactionUsage?: readonly Usage[];
};
export function agentContextReadout(
  input: AgentContextReadoutInput,
  counter?: ContextOverheadCounter,
): ContextReadout | undefined {
  return contextReadout({
    messages: input.messages,
    contextWindow: input.model?.contextWindow ?? 0,
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    reserveTokens: expectedOutputTokens(),
    parts: input.parts,
  }, counter);
}

/** Non-transcript load the compaction threshold adds, measured exactly as the readout does. */
export function agentContextOverheadTokens(
  input: Pick<AgentServiceReadoutInput, "settings" | "systemPrompt" | "tools">,
  counter?: ContextOverheadCounter,
): number {
  return contextOverheadTokens({
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    reserveTokens: expectedOutputTokens(),
  }, counter);
}

/** True when some turn on this exact provider, model, and API already recorded a cost. */
export function hasCountedCostForModel(messages: readonly AgentMessage[], model: { provider: string; id: string; api: string }): boolean {
  return messages.some((m) => m.role === "assistant" && m.provider === model.provider && m.model === model.id && m.api === model.api && (m.usage?.cost?.totalFromProvider === true || (m.usage?.cost?.total ?? 0) > 0));
}

/** True when a reply carried the unknown-cost marker (usage missing from the gateway). */
export function hasUnknownUsage(message: AgentMessage): boolean {
  if (message.role !== "assistant") return false;
  const usage = (message as { usage?: { unknown?: boolean; cost?: { unknown?: boolean } } }).usage;
  return usage?.unknown === true || usage?.cost?.unknown === true;
}

/** True when any reply on this model has an unknown cost, so its total cannot be trusted as $0. */
export function hasUnknownCostForModel(messages: readonly AgentMessage[], model: { provider: string; id: string; api: string }): boolean {
  return messages.some(
    (m) => m.role === "assistant" && m.provider === model.provider && m.model === model.id && m.api === model.api && hasUnknownUsage(m),
  );
}

export function agentSessionUsage(input: AgentSessionUsageReadoutInput): Usage {
  const total = sumSessionUsage(input.messages, input.subagentUsage);
  if (input.carriedUsage) addUsage(total, input.carriedUsage);
  const pending = input.pendingReports ?? [];
  addUsage(total, sumSubagentResultUsage(pending).usage);
  const allMessages = [...input.messages, ...pending];
  // A stopped child's spend counts from its waiting report while that report
  // waits, so its problem record must not count it too (#578 SC-4, G7).
  if (input.problems) addUsage(total, stoppedChildrenUsage(input.problems, allMessages));
  if (input.persistedCompactionUsage) {
    for (const usage of input.persistedCompactionUsage) addUsage(total, usage);
  }
  if (input.persistedSubagentUsage && input.persistedSubagentUsage.length > 0) {
    const covered = new Set<string>();
    for (const message of allMessages) {
      const report = message.role === "user" ? parseSubagentReport(messageText(message)) : null;
      if (report) covered.add(subagentRunKey(report.toolCallId, report.childId));
    }
    for (const run of collectCompactedChildRuns(allMessages)) covered.add(subagentRunKey(run.toolCallId, run.childId));
    for (const key of stoppedChildProblemKeys(input.problems ?? [])) covered.add(key);
    const live = input.liveChildIds ?? new Set<string>();
    for (const record of input.persistedSubagentUsage) {
      if (covered.has(subagentRunKey(record.toolCallId, record.childId))) continue;
      if (live.has(record.childId)) continue;
      addUsage(total, fromChildUsage(record.usage));
    }
  }
  return total;
}

export function agentCompactionCount(input: Pick<AgentServiceReadoutInput, "messages">): number {
  return compactionCount(input.messages);
}

export function agentSupportsImages(model: Model<Api> | undefined): boolean {
  return !!model?.input?.includes("image");
}

type UsageModel = { provider: string; id: string; api: string; baseUrl: string; cost: Model<Api>["cost"] | undefined };

/** True when the active model's cost is unknown: no price, or missing gateway usage. */
export function sessionPriceUnknown(model: UsageModel, messages: readonly AgentMessage[]): boolean {
  return (
    (isPriceUnknown(model) && !hasCountedCostForModel(messages, model)) ||
    hasUnknownCostForModel(messages, model)
  );
}

/** The once-per-chat warning text when a spend cap cannot count this model's cost. */
export function priceUnknownCapNotice(
  model: UsageModel,
  modelId: string,
  messages: readonly AgentMessage[],
  extraUnknownUsage = false,
): string | undefined {
  const missingPrice = isPriceUnknown(model) && !hasCountedCostForModel(messages, model);
  if (!missingPrice && !extraUnknownUsage && !hasUnknownCostForModel(messages, model)) return undefined;
  const reason = missingPrice
    ? `The price of ${modelId} is unknown`
    : `The cost of ${modelId} is unknown (the gateway did not report usage)`;
  return `Agentic Chat: ${reason}, so the spend limits cannot stop this conversation.`;
}
