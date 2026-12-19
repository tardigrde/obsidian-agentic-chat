import type { ThinkingChoice } from "../constants";
import { formatUsd } from "../utils/format-usd";
import { clampThinkingChoice, type ModelConfig, type ProviderId } from "../llm/models";

export interface PromptRunPreflight {
  isStreaming: boolean;
  hasApiKey: boolean;
  /** The active model id; an empty value blocks the send before any request. */
  modelId?: string;
  provider: ProviderId;
  spendCapUsd: number;
  sessionCostUsd: number;
  /** Cap on everything every conversation has spent (0 = off) and the amount spent so far. */
  totalCapUsd?: number;
  totalSpentUsd?: number;
}

export interface SpendCapEnforcementInput {
  isStreaming: boolean;
  spendCapUsd: number;
  sessionCostUsd: number;
  totalCapUsd?: number;
  totalSpentUsd?: number;
}

/** The all-conversations cap is reached; the text tells the user how to raise it. */
function totalCapReached(input: { totalCapUsd?: number; totalSpentUsd?: number }): boolean {
  return (input.totalCapUsd ?? 0) > 0 && (input.totalSpentUsd ?? 0) >= (input.totalCapUsd ?? 0);
}

function totalCapMessage(input: { totalCapUsd?: number; totalSpentUsd?: number }): string {
  return (
    `Spend cap of ${formatUsd(input.totalCapUsd ?? 0)} reached across all conversations ` +
    `(${formatUsd(input.totalSpentUsd ?? 0)} spent). Raise "Spend cap, all conversations" in settings to continue.`
  );
}

export type SpendCapInput = Omit<SpendCapEnforcementInput, "isStreaming">;

/** The one check before new spend starts (a prompt, a subagent): the reached cap and how to raise it. */
export function spendCapBlockReason(input: SpendCapInput): string | undefined {
  if (input.spendCapUsd > 0 && input.sessionCostUsd >= input.spendCapUsd) {
    return (
      `Spend cap of ${formatUsd(input.spendCapUsd)} reached for this conversation. ` +
      'Raise "Spend cap per conversation" in settings or start a new conversation.'
    );
  }
  if (totalCapReached(input)) return totalCapMessage(input);
  return undefined;
}

export function promptRunBlockReason(input: PromptRunPreflight): string | undefined {
  if (input.isStreaming) return "The agent is already responding.";
  if (input.modelId !== undefined && !input.modelId.trim()) {
    return "Choose a model in Settings → Models before sending a prompt.";
  }
  if (!input.hasApiKey) return `Add a ${input.provider} API key in plugin settings before sending a prompt.`;
  return spendCapBlockReason(input);
}

export function spendCapAbortReason(input: SpendCapEnforcementInput): string | undefined {
  if (!input.isStreaming) return undefined;
  if (totalCapReached(input)) return `${totalCapMessage(input)} Stopped this turn.`;
  if (input.spendCapUsd <= 0) return undefined;
  if (input.sessionCostUsd < input.spendCapUsd) return undefined;
  return `Spend cap of ${formatUsd(input.spendCapUsd)} reached — stopped this turn.`;
}

export function normalizeSteeringText(text: string): string | null {
  return text.trim() || null;
}

export function normalizeModelOverride(modelId: string | null): string | null {
  return modelId?.trim() || null;
}

export function visibleModelOverride(provider: ProviderId, modelOverride: string | null): string | null {
  return provider === "openrouter" || provider === "openai-compatible" ? modelOverride : null;
}

export function resolveModelConfigForTurn(config: ModelConfig, modelOverride: string | null): ModelConfig {
  if ((config.provider === "openrouter" || config.provider === "openai-compatible") && modelOverride) {
    return { ...config, modelId: modelOverride };
  }
  return config;
}

export function resolveThinkingLevelForTurn(
  stored: ThinkingChoice,
  offered: ThinkingChoice[],
): ThinkingChoice {
  return clampThinkingChoice(stored, offered);
}
