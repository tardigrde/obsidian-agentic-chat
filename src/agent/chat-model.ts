import type { ThinkingChoice } from "../constants";
import { deprecated } from "../deprecations";
import type { ModelConfig, ProviderId } from "../llm/models";
import { apiKeyForProfile, defaultProfileId, profileModelConfig, resolveProfile } from "../profile-settings";
import { isStartingProfileId } from "../profiles";
import { activeModelConfig, activeModelId, type AgenticChatSettings } from "../settings-schema";
import type { SessionDefaults } from "../session/session-manager";
import type { StoredModelSelection } from "../session/stored-model";

/** Why a chat cannot use the profile it saved. It must not send before the user picks one. */
export interface LostProfile {
  reason: "deleted" | "no-key";
  name?: string;
}

/** The profile, model, and effort one chat uses for its next turn. */
export interface ResolvedChatModel {
  profileId: string;
  provider: ProviderId;
  modelId: string;
  thinkingLevel: ThinkingChoice;
  lost?: LostProfile;
}

/** A resolved chat model plus the provider wiring a caller needs to build it. */
export interface ActiveChatModelContext {
  provider: ProviderId;
  modelConfig: ModelConfig;
  thinkingLevel: ThinkingChoice;
}

/** What the default profile gives a new chat. */
export function defaultChatModel(settings: AgenticChatSettings): ResolvedChatModel {
  const profileId = defaultProfileId(settings);
  const profile = resolveProfile(settings, profileId);
  if (profile) {
    return { profileId, provider: profile.provider, modelId: profile.model, thinkingLevel: profile.thinkingLevel };
  }
  return { profileId, provider: settings.provider, modelId: activeModelId(settings), thinkingLevel: settings.thinkingLevel };
}

/** What a new session stores: the default profile's model and effort. */
export function newSessionDefaults(settings: AgenticChatSettings): SessionDefaults {
  const { profileId, modelId, thinkingLevel } = defaultChatModel(settings);
  return { ...storedModelFor(settings, profileId, modelId), thinkingLevel };
}

export function defaultChatModelContext(settings: AgenticChatSettings): ActiveChatModelContext {
  const selection = defaultChatModel(settings);
  return { provider: selection.provider, modelConfig: chatModelConfig(settings, selection.profileId, selection.modelId), thinkingLevel: selection.thinkingLevel };
}

/**
 * Resolve a chat's model from what its session stored: the chat keeps its own
 * profile/model/effort when stored; a session with no stored model follows the
 * default profile. A stored profile that is gone or has no key is `lost`: the
 * chat never moves to another provider by itself (#673). The default profile
 * without a key is the normal "add a key" state of a new install, not a loss.
 */
export function resolveChatModel(
  settings: AgenticChatSettings,
  stored: StoredModelSelection | null | undefined,
): ResolvedChatModel {
  const fallback = defaultChatModel(settings);
  const model = stored?.model;
  if (!model) return { ...fallback, thinkingLevel: stored?.thinkingLevel ?? fallback.thinkingLevel };
  const profileId = model.profile ?? model.provider;
  const profile = resolveProfile(settings, profileId);
  const thinkingLevel = stored.thinkingLevel ?? profile?.thinkingLevel ?? fallback.thinkingLevel;
  if (!profile) {
    deprecated("session-missing-profile-no-fallback");
    return { profileId, provider: fallback.provider, modelId: model.modelId, thinkingLevel, lost: { reason: "deleted" } };
  }
  const selection = { profileId, provider: profile.provider, modelId: model.modelId.trim() || profile.model, thinkingLevel };
  if (profileId === fallback.profileId || apiKeyForProfile(settings, profileId)) return selection;
  deprecated("session-missing-profile-no-fallback");
  return { ...selection, lost: { reason: "no-key", name: profile.name } };
}

/** What the user reads when a chat's profile is lost: what happened and what to do. */
export function lostProfileMessage(lost: LostProfile): string {
  const pick = "Pick a profile to continue: click the model name or run /model.";
  return lost.reason === "deleted"
    ? `This chat's model profile no longer exists. ${pick}`
    : `This chat's model profile "${lost.name ?? "unknown"}" has no API key. Add it in Settings → Models. Or: ${pick}`;
}

/**
 * Build a model config for a chat's profile and model. A profile that is gone
 * borrows the default's shape for display, but keeps its id: no key is found for it.
 */
export function chatModelConfig(settings: AgenticChatSettings, profileId: string, modelId: string): ModelConfig {
  const own = profileModelConfig(settings, profileId, modelId);
  if (own) return own;
  const shape = profileModelConfig(settings, defaultProfileId(settings), modelId) ?? { ...activeModelConfig(settings), modelId };
  return { ...shape, profileId };
}

/** How a session stores a pick. A starting profile is named by its provider alone, as before profiles existed. */
export function storedModelFor(settings: AgenticChatSettings, profileId: string, modelId: string): { provider: ProviderId; modelId: string; profile?: string } {
  const profile = resolveProfile(settings, profileId);
  if (!profile) throw new Error("That model profile no longer exists. Pick another one.");
  return { provider: profile.provider, modelId, ...(isStartingProfileId(profileId) ? {} : { profile: profileId }) };
}
