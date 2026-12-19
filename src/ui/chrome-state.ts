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
}): ModelPillState {
  const providerLabel = modelProviderLabel(input.provider);
  return {
    fullModel: input.activeModelId,
    shortModel: shortModelLabel(input.activeModelId),
    title: `${providerLabel} · ${input.activeModelId}`,
  };
}

