import { shortModelLabel } from "./format";

export interface ModelPillState {
  fullModel: string;
  shortModel: string;
  title: string;
}

export function modelProviderLabel(provider: string): string {
  if (provider === "ollama") return "Ollama";
  if (provider === "openai-compatible") return "OpenAI-compatible";
  return "OpenRouter";
}

export function buildModelPillState(input: {
  provider: string;
  activeModelId: string;
  /** The name of the chat's model profile; the provider's name when absent. */
  profileName?: string;
  /** Why the chat's profile cannot be used (#673). */
  lostProfile?: string;
}): ModelPillState {
  if (input.lostProfile) return { fullModel: input.activeModelId, shortModel: "Pick a profile", title: input.lostProfile };
  const providerLabel = input.profileName ?? modelProviderLabel(input.provider);
  return {
    fullModel: input.activeModelId,
    shortModel: shortModelLabel(input.activeModelId),
    title: `${providerLabel} · ${input.activeModelId}`,
  };
}

