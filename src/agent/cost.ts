import type { AgentModel } from "../llm/models";

/** Per-million-token pricing as carried on a pi-ai model (either wire format). */
type ModelCost = AgentModel["cost"];

/** A pre-send estimate of the next request's size and cost. */
export interface RequestCostEstimate {
  /** Estimated input (context) tokens for the next request. */
  inputTokens: number;
  /** Assumed output tokens for the next request. */
  outputTokens: number;
  /** Estimated USD cost; 0 when the model has no pricing. */
  usd: number;
  /** True when pricing data is missing so the UI can show $? instead of $0. */
  isUnknown?: boolean;
}

/** Assumed output tokens when the user hasn't set an explicit max. */
export const DEFAULT_EXPECTED_OUTPUT_TOKENS = 1_000;

/** Estimate one request's USD cost from token counts and per-million pricing. */
export function estimateRequestCost(params: {
  inputTokens: number;
  outputTokens: number;
  cost: ModelCost | undefined;
}): RequestCostEstimate {
  const { inputTokens, outputTokens, cost } = params;
  const inRate = cost?.input ?? 0;
  const outRate = cost?.output ?? 0;
  const usd = (inputTokens / 1_000_000) * inRate + (outputTokens / 1_000_000) * outRate;
  return { inputTokens, outputTokens, usd };
}

/** True when the model has real pricing, so a cost estimate is meaningful (not just $0). */
export function hasPricing(cost: ModelCost | undefined): boolean {
  return !!cost && ((cost.input ?? 0) > 0 || (cost.output ?? 0) > 0);
}

/**
 * True when the model's price is unknown: not Ollama (known-free) and no
 * catalog or gateway price on the model. A recorded $0 for such a model is
 * "unknown", never "free" — the composer shows `$?` and spend caps cannot
 * count the conversation (a billed `totalFromProvider` turn for this model
 * disproves it).
 */
export function isPriceUnknown(model: { provider: string; cost: ModelCost | undefined } | undefined): boolean {
  return !!model && model.provider !== "ollama" && !hasPricing(model.cost);
}
