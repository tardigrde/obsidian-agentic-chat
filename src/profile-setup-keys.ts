import type { ProviderId } from "./llm/models";
import { resolveProfile, type ProfilePatch } from "./profile-settings";
import type { AgenticChatSettings } from "./settings-schema";

/** The settings-tab rows of a model profile, named after the flat provider keys (1.x contract). */

interface ProfileSetupKeyBinding {
  readonly provider: ProviderId;
  readonly field: keyof ProfilePatch;
}

/** Flat settings-row keys mapped onto unified {@link ProfilePatch} fields. */
const PROFILE_SETUP_KEYS: Readonly<Record<string, ProfileSetupKeyBinding>> = {
  openrouterApiKey: { provider: "openrouter", field: "apiKey" },
  openrouterModel: { provider: "openrouter", field: "model" },
  ollamaBaseUrl: { provider: "ollama", field: "baseUrl" },
  ollamaBaseUrlCredentials: { provider: "ollama", field: "baseUrlCredentials" },
  ollamaModel: { provider: "ollama", field: "model" },
  openaiCompatibleBaseUrl: { provider: "openai-compatible", field: "baseUrl" },
  openaiCompatibleBaseUrlCredentials: { provider: "openai-compatible", field: "baseUrlCredentials" },
  openaiCompatibleApiFormat: { provider: "openai-compatible", field: "apiFormat" },
  openaiCompatibleApiKey: { provider: "openai-compatible", field: "apiKey" },
  openaiCompatibleModel: { provider: "openai-compatible", field: "model" },
  openaiCompatibleContextWindow: { provider: "openai-compatible", field: "contextWindow" },
};

export function isProfileSetupKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(PROFILE_SETUP_KEYS, key);
}

/** Read one flat profile setup key from `id` (or the key's starting provider if `id` is another provider). */
export function readProfileSetupField(settings: AgenticChatSettings, id: string, key: string): unknown {
  const binding = Object.prototype.hasOwnProperty.call(PROFILE_SETUP_KEYS, key) ? PROFILE_SETUP_KEYS[key] : undefined;
  if (!binding) return undefined;
  const profile = resolveProfile(settings, id);
  if (profile && profile.provider === binding.provider) return profile[binding.field];
  return (settings as unknown as Record<string, unknown>)[key];
}

/** Build a {@link ProfilePatch} for one flat profile setup key, or undefined if `key` is not one. */
export function profilePatchForSetupKey(key: string, value: unknown): { provider: ProviderId; patch: ProfilePatch } | undefined {
  const binding = Object.prototype.hasOwnProperty.call(PROFILE_SETUP_KEYS, key) ? PROFILE_SETUP_KEYS[key] : undefined;
  if (!binding) return undefined;
  return { provider: binding.provider, patch: { [binding.field]: value } };
}
