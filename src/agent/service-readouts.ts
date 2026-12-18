import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { AgenticChatSettings } from "../settings-schema";
import { sumSessionUsage, sumSubagentResultUsage } from "./session-usage";
import { stoppedChildrenUsage, type AgentProblem } from "./agent-problems";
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
  problems?: readonly AgentProblem[];
  /** Reports waiting in the session queue: their spend counts before they enter the transcript (G7). */
  pendingReports?: readonly AgentMessage[];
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

export function agentSessionUsage(input: AgentSessionUsageReadoutInput): Usage {
  const total = sumSessionUsage(input.messages, input.subagentUsage);
  const pending = input.pendingReports ?? [];
  addUsage(total, sumSubagentResultUsage(pending).usage);
  // A stopped child's spend counts from its waiting report while that report
  // waits, so its problem record must not count it too (#578 SC-4, G7).
  if (input.problems) addUsage(total, stoppedChildrenUsage(input.problems, [...input.messages, ...pending]));
  return total;
}

export function agentCompactionCount(input: Pick<AgentServiceReadoutInput, "messages">): number {
  return compactionCount(input.messages);
}

export function agentSupportsImages(model: Model<Api> | undefined): boolean {
  return !!model?.input?.includes("image");
}
