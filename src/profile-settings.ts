import { NO_API_KEY_PLACEHOLDER, THINKING_CHOICE_ORDER, type ThinkingChoice } from "./constants";
import {
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  type OpenAICompatibleApiFormat,
} from "./llm/model-urls";
import { modelBaseUrl, type ModelConfig, type ProfiledModel, type ProviderId, PROVIDERS } from "./llm/models";
import {
  cleanProfileName,
  defaultProfileBaseUrl,
  isModelProfile,
  isStartingProfileId,
  MAX_PROFILE_NAME,
  type ModelProfile,
  type StartingProfileEntry,
} from "./profiles";
import { PROVIDER_LABELS, type AgenticChatSettings } from "./settings-schema";
import { clearPreservedSetting } from "./settings-engine";
import { isPrivateNetworkUrl } from "./utils/host-policy";
import { isRecord } from "./utils/records";
import { splitUrlUserinfo, trimTrailingChar } from "./utils/url";

/**
 * Reading and editing model profiles (#673). Callers read a unified
 * {@link ResolvedProfile} via {@link resolveProfile} and write through
 * {@link updateProfile} rather than building synthetic `AgenticChatSettings`
 * copies. Starting profiles stay backed by the 1.x flat provider keys; custom
 * profiles live in `settings.profiles[id]`.
 */

export interface ProfileSummary {
  id: string;
  name: string;
  provider: ProviderId;
  isDefault: boolean;
}

/** Unified read model for any starting or custom model profile. */
export interface ResolvedProfile {
  readonly id: string;
  readonly name: string;
  readonly provider: ProviderId;
  readonly isStarting: boolean;
  readonly isDefault: boolean;
  readonly baseUrl: string;
  readonly baseUrlCredentials: string;
  readonly apiFormat: OpenAICompatibleApiFormat;
  readonly apiKey: string;
  readonly model: string;
  readonly contextWindow: number;
  readonly thinkingLevel: ThinkingChoice;
}

/** Fields editable on any profile through {@link updateProfile}. */
export type ProfilePatch = Partial<
  Pick<ModelProfile, "baseUrl" | "baseUrlCredentials" | "apiFormat" | "apiKey" | "model" | "contextWindow" | "thinkingLevel">
>;

function startingEntry(settings: AgenticChatSettings, id: ProviderId): StartingProfileEntry {
  const entry = Object.prototype.hasOwnProperty.call(settings.profiles, id) ? settings.profiles[id] : undefined;
  return isRecord(entry) ? entry : {};
}

function customProfile(settings: AgenticChatSettings, id: string): ModelProfile | undefined {
  if (!Object.prototype.hasOwnProperty.call(settings.profiles, id)) return undefined;
  const entry = settings.profiles[id];
  return isModelProfile(id, entry) ? entry : undefined;
}

/** Ids of every usable profile: the starting ones first, then in the order they were added. */
function profileIds(settings: AgenticChatSettings): string[] {
  const ids = [
    ...PROVIDERS.filter((id) => startingEntry(settings, id).deleted !== true),
    ...Object.keys(settings.profiles).filter((id) => customProfile(settings, id) !== undefined),
  ];
  // Two devices can each delete "the other" profile; one setup must stay usable.
  return ids.length > 0 ? ids : [settings.provider];
}

export function hasProfile(settings: AgenticChatSettings, id: string): boolean {
  return profileIds(settings).includes(id);
}

/** The profile new chats use. A default that is gone falls back to a profile that exists. */
export function defaultProfileId(settings: AgenticChatSettings): string {
  const ids = profileIds(settings);
  return [settings.defaultProfile, settings.provider].find((id) => ids.includes(id)) ?? ids[0];
}

export function profileName(settings: AgenticChatSettings, id: string): string | undefined {
  if (isStartingProfileId(id)) {
    const name = startingEntry(settings, id).name;
    return (typeof name === "string" && cleanProfileName(name)) || PROVIDER_LABELS[id];
  }
  return customProfile(settings, id)?.name;
}

export function listProfiles(settings: AgenticChatSettings): ProfileSummary[] {
  const defaultId = defaultProfileId(settings);
  return profileIds(settings).map((id) => ({
    id,
    name: profileName(settings, id) ?? id,
    provider: isStartingProfileId(id) ? id : (customProfile(settings, id)?.provider ?? settings.provider),
    isDefault: id === defaultId,
  }));
}

function startingThinkingLevel(settings: AgenticChatSettings, id: ProviderId): ThinkingChoice | undefined {
  const level = startingEntry(settings, id).thinkingLevel;
  return THINKING_CHOICE_ORDER.find((candidate) => candidate === level);
}

function startingProfileFields(settings: AgenticChatSettings, id: ProviderId): Omit<ResolvedProfile, "id" | "name" | "provider" | "isStarting" | "isDefault" | "thinkingLevel"> {
  if (id === "openrouter") {
    return {
      baseUrl: "",
      baseUrlCredentials: "",
      apiFormat: "chat-completions",
      apiKey: settings.openrouterApiKey,
      model: settings.openrouterModel,
      contextWindow: 0,
    };
  }
  if (id === "ollama") {
    return {
      baseUrl: settings.ollamaBaseUrl,
      baseUrlCredentials: settings.ollamaBaseUrlCredentials,
      apiFormat: "chat-completions",
      apiKey: "",
      model: settings.ollamaModel,
      contextWindow: 0,
    };
  }
  return {
    baseUrl: settings.openaiCompatibleBaseUrl,
    baseUrlCredentials: settings.openaiCompatibleBaseUrlCredentials,
    apiFormat: settings.openaiCompatibleApiFormat,
    apiKey: settings.openaiCompatibleApiKey,
    model: settings.openaiCompatibleModel,
    contextWindow: settings.openaiCompatibleContextWindow,
  };
}

/**
 * Resolve one profile into a unified read model. Undefined when the profile
 * does not exist. Untouched starting profiles inherit flat `thinkingLevel`.
 */
export function resolveProfile(settings: AgenticChatSettings, id: string): ResolvedProfile | undefined {
  if (!hasProfile(settings, id)) return undefined;
  const isDefault = id === defaultProfileId(settings);
  if (isStartingProfileId(id)) {
    return {
      id,
      name: profileName(settings, id) ?? PROVIDER_LABELS[id],
      provider: id,
      isStarting: true,
      isDefault,
      ...startingProfileFields(settings, id),
      thinkingLevel: startingThinkingLevel(settings, id) ?? settings.thinkingLevel,
    };
  }
  const profile = customProfile(settings, id);
  if (!profile) return undefined;
  return {
    id,
    name: profile.name,
    provider: profile.provider,
    isStarting: false,
    isDefault,
    baseUrl: profile.baseUrl,
    baseUrlCredentials: profile.baseUrlCredentials,
    apiFormat: profile.apiFormat,
    apiKey: profile.apiKey,
    model: profile.model,
    contextWindow: profile.contextWindow,
    thinkingLevel: profile.thinkingLevel,
  };
}

/** The model config of a profile, for its own model or another one. */
export function profileModelConfig(settings: AgenticChatSettings, id: string, modelId?: string): ModelConfig | undefined {
  const profile = resolveProfile(settings, id);
  if (!profile) return undefined;
  return {
    profileId: id,
    provider: profile.provider,
    modelId: modelId ?? profile.model,
    privacy: settings.privacy,
    ollamaBaseUrl: (profile.provider === "ollama" ? profile.baseUrl : settings.ollamaBaseUrl) || DEFAULT_OLLAMA_BASE_URL,
    ollamaBaseUrlCredentials: profile.provider === "ollama" ? profile.baseUrlCredentials : settings.ollamaBaseUrlCredentials,
    openaiCompatibleBaseUrl:
      (profile.provider === "openai-compatible" ? profile.baseUrl : settings.openaiCompatibleBaseUrl) ||
      DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
    openaiCompatibleBaseUrlCredentials:
      profile.provider === "openai-compatible" ? profile.baseUrlCredentials : settings.openaiCompatibleBaseUrlCredentials,
    openaiCompatibleApiFormat:
      profile.provider === "openai-compatible" ? profile.apiFormat : settings.openaiCompatibleApiFormat,
    openaiCompatibleContextWindow:
      profile.provider === "openai-compatible" ? profile.contextWindow : settings.openaiCompatibleContextWindow,
  };
}

/** A profile's own key, or undefined when it has none (or does not exist). */
export function apiKeyForProfile(settings: AgenticChatSettings, id: string): string | undefined {
  const profile = resolveProfile(settings, id);
  if (!profile) return undefined;
  if (profile.provider === "ollama") return "ollama";
  if (profile.provider === "openai-compatible") {
    const key = profile.apiKey.trim();
    if (key) return key;
    return isPrivateNetworkUrl(profile.baseUrl) ? NO_API_KEY_PLACEHOLDER : undefined;
  }
  return profile.apiKey.trim() || undefined;
}

/**
 * The key for one request. It belongs to the profile the model was built from,
 * and only while that profile still has the base URL the model points at: a
 * deleted or moved profile gets no key, never another profile's.
 */
export function apiKeyForModel(
  settings: AgenticChatSettings,
  model: ProfiledModel & { provider: string; baseUrl: string },
): string | undefined {
  const id = model.profileId ?? model.provider;
  const config = profileModelConfig(settings, id);
  if (!config || config.provider !== model.provider || plainBaseUrl(modelBaseUrl(config)) !== plainBaseUrl(model.baseUrl)) return undefined;
  return apiKeyForProfile(settings, id);
}

/**
 * Request headers for this key: a gateway with no key gets no Authorization
 * header at all, and a key added during a retry wait is not held back.
 */
export function keyHeaders(headers: Record<string, string | null>, apiKey: string): Record<string, string | null> {
  const { authorization, ...rest } = headers;
  if (apiKey === NO_API_KEY_PLACEHOLDER) return { ...rest, authorization: null };
  return authorization ? { ...rest, authorization } : rest;
}

/** One spelling per server: default port, host case, a trailing dot or slash do not make another one. */
function plainBaseUrl(url: string): string {
  const plain = splitUrlUserinfo(url).url;
  try {
    const { protocol, hostname, port, pathname, search } = new URL(plain);
    return `${protocol}//${trimTrailingChar(hostname, ".")}:${port}${trimTrailingChar(pathname, "/")}${search}`;
  } catch {
    return trimTrailingChar(plain, "/");
  }
}

/**
 * The key for a background question to a gateway: when `profileId` is given,
 * only that profile's own key (never another profile's key on the same URL);
 * otherwise any profile with that exact base URL, a real key first.
 */
export function apiKeyForGateway(settings: AgenticChatSettings, provider: ProviderId, baseUrl: string, profileId?: string): string | undefined {
  // Ollama is asked at its root, and streams through `<root>/v1`.
  const target = plainBaseUrl(provider === "ollama" ? `${trimTrailingChar(baseUrl, "/").replace(/\/v1$/i, "")}/v1` : baseUrl);
  let keyless: string | undefined;
  for (const id of profileId ? [profileId] : profileIds(settings)) {
    const config = profileModelConfig(settings, id);
    if (config?.provider !== provider || plainBaseUrl(modelBaseUrl(config)) !== target) continue;
    const key = apiKeyForProfile(settings, id);
    if (key && key !== NO_API_KEY_PLACEHOLDER) return key;
    keyless ??= key;
  }
  return keyless;
}

// ── Edits. Callers save through SettingsStore.update. ────────────────────────

function newProfileId(settings: AgenticChatSettings): string {
  for (;;) {
    const bytes = window.crypto.getRandomValues(new Uint8Array(6));
    const id = `p-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    if (!Object.prototype.hasOwnProperty.call(settings.profiles, id)) return id;
  }
}

function nameTaken(settings: AgenticChatSettings, name: string, exceptId?: string): boolean {
  const wanted = name.toLowerCase();
  return listProfiles(settings).some((profile) => profile.id !== exceptId && profile.name.toLowerCase() === wanted);
}

/** `base`, or `base 2`, `base 3`, ... when a profile already has that name. */
function freeName(settings: AgenticChatSettings, base: string): string {
  const cleaned = cleanProfileName(base);
  let name = cleaned;
  let count = 1;
  while (nameTaken(settings, name)) {
    count += 1;
    const suffix = ` ${count}`;
    name = `${cleaned.slice(0, MAX_PROFILE_NAME - suffix.length)}${suffix}`;
  }
  return name;
}

/** Why `name` cannot be this profile's name, or undefined. The agent and the picker find a profile by its name. */
export function profileNameProblem(settings: AgenticChatSettings, id: string, name: string): string | undefined {
  const cleaned = cleanProfileName(name);
  if (!cleaned) return "Enter a name. The old name stays.";
  if (nameTaken(settings, cleaned, id)) return `Another profile is called "${cleaned}". The old name stays.`;
  return undefined;
}

export function addProfile(settings: AgenticChatSettings, provider: ProviderId): string {
  const id = newProfileId(settings);
  settings.profiles[id] = {
    name: freeName(settings, "New profile"),
    provider,
    baseUrl: defaultProfileBaseUrl(provider),
    baseUrlCredentials: "",
    apiFormat: "chat-completions",
    apiKey: "",
    model: "",
    contextWindow: 0,
    thinkingLevel: "default",
  };
  return id;
}

/** Copy a profile. Its key and URL credentials are not copied (owner decision, #673). */
export function duplicateProfile(settings: AgenticChatSettings, sourceId: string): string | undefined {
  const source = resolveProfile(settings, sourceId);
  if (!source) return undefined;
  const name = `${source.name || "Profile"} copy`;
  const id = addProfile(settings, source.provider);
  const copy = settings.profiles[id] as ModelProfile;
  const baseUrl = source.provider === "openrouter" ? "" : splitUrlUserinfo(source.baseUrl).url;
  settings.profiles[id] = {
    ...copy,
    name: freeName(settings, name),
    baseUrl,
    apiFormat: source.provider === "openai-compatible" ? source.apiFormat : settings.openaiCompatibleApiFormat,
    model: source.model,
    contextWindow: source.provider === "openai-compatible" ? source.contextWindow : 0,
    thinkingLevel: source.thinkingLevel,
  };
  return id;
}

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

function applyOpenRouterPatch(settings: AgenticChatSettings, patch: ProfilePatch): void {
  if (patch.apiKey !== undefined) settings.openrouterApiKey = patch.apiKey;
  if (patch.model !== undefined) settings.openrouterModel = patch.model;
}

function applyOllamaPatch(settings: AgenticChatSettings, patch: ProfilePatch): void {
  if (patch.baseUrl !== undefined) settings.ollamaBaseUrl = patch.baseUrl;
  if (patch.baseUrlCredentials !== undefined) settings.ollamaBaseUrlCredentials = patch.baseUrlCredentials;
  if (patch.model !== undefined) settings.ollamaModel = patch.model;
}

function applyOpenAICompatiblePatch(settings: AgenticChatSettings, patch: ProfilePatch): void {
  if (patch.baseUrl !== undefined) settings.openaiCompatibleBaseUrl = patch.baseUrl;
  if (patch.baseUrlCredentials !== undefined) settings.openaiCompatibleBaseUrlCredentials = patch.baseUrlCredentials;
  if (patch.apiFormat !== undefined) settings.openaiCompatibleApiFormat = patch.apiFormat;
  if (patch.apiKey !== undefined) settings.openaiCompatibleApiKey = patch.apiKey;
  if (patch.model !== undefined) settings.openaiCompatibleModel = patch.model;
  if (patch.contextWindow !== undefined) settings.openaiCompatibleContextWindow = patch.contextWindow;
}

const STARTING_PATCHERS: Record<ProviderId, (settings: AgenticChatSettings, patch: ProfilePatch) => void> = {
  openrouter: applyOpenRouterPatch,
  ollama: applyOllamaPatch,
  "openai-compatible": applyOpenAICompatiblePatch,
};

function applyStartingPatch(settings: AgenticChatSettings, id: ProviderId, patch: ProfilePatch): void {
  STARTING_PATCHERS[id](settings, patch);
  if (patch.thinkingLevel !== undefined) setProfileThinkingLevel(settings, id, patch.thinkingLevel);
}

/**
 * Update one profile's fields directly in place: starting profiles write to
 * their 1.x flat keys, custom profiles write to `settings.profiles[id]`.
 */
export function updateProfile(settings: AgenticChatSettings, id: string, patch: ProfilePatch): boolean {
  if (!hasProfile(settings, id)) return false;
  if (isStartingProfileId(id)) {
    applyStartingPatch(settings, id, patch);
    return true;
  }
  const profile = customProfile(settings, id);
  if (!profile) return false;
  if (patch.baseUrl !== undefined) profile.baseUrl = patch.baseUrl;
  if (patch.baseUrlCredentials !== undefined) profile.baseUrlCredentials = patch.baseUrlCredentials;
  if (patch.apiFormat !== undefined) profile.apiFormat = patch.apiFormat;
  if (patch.apiKey !== undefined) profile.apiKey = patch.apiKey;
  if (patch.model !== undefined) profile.model = patch.model;
  if (patch.contextWindow !== undefined) profile.contextWindow = patch.contextWindow;
  if (patch.thinkingLevel !== undefined) {
    profile.thinkingLevel = patch.thinkingLevel;
    clearPreservedSetting(settings, ["profiles", id, "thinkingLevel"]);
  }
  return true;
}

export function renameProfile(settings: AgenticChatSettings, id: string, name: string): boolean {
  if (!hasProfile(settings, id) || profileNameProblem(settings, id, name)) return false;
  const cleaned = cleanProfileName(name);
  if (isStartingProfileId(id)) settings.profiles[id] = { ...startingEntry(settings, id), name: cleaned };
  else (settings.profiles[id] as ModelProfile).name = cleaned;
  return true;
}

export function setProfileThinkingLevel(settings: AgenticChatSettings, id: string, level: ThinkingChoice): boolean {
  if (!hasProfile(settings, id)) return false;
  if (isStartingProfileId(id)) {
    settings.profiles[id] = { ...startingEntry(settings, id), thinkingLevel: level };
    clearPreservedSetting(settings, ["profiles", id, "thinkingLevel"]);
    if (id === settings.provider) {
      settings.thinkingLevel = level;
      clearPreservedSetting(settings, ["thinkingLevel"]);
    }
    return true;
  }
  const profile = customProfile(settings, id);
  if (!profile) return false;
  profile.thinkingLevel = level;
  clearPreservedSetting(settings, ["profiles", id, "thinkingLevel"]);
  return true;
}

export function setDefaultProfile(settings: AgenticChatSettings, id: string): boolean {
  if (!hasProfile(settings, id)) return false;
  if (isStartingProfileId(id)) {
    settings.provider = id;
    settings.defaultProfile = "";
  } else {
    settings.defaultProfile = id;
  }
  return true;
}

/**
 * Delete a profile that is not the default. A starting profile keeps its flat
 * keys (the 1.x contract) at their stored values except its key, and is hidden.
 * The caller clears a custom profile's secrets.
 */
export function deleteProfile(settings: AgenticChatSettings, id: string): boolean {
  if (!hasProfile(settings, id) || defaultProfileId(settings) === id) return false;
  if (!isStartingProfileId(id)) {
    delete settings.profiles[id];
    return true;
  }
  settings.profiles[id] = { ...startingEntry(settings, id), deleted: true };
  if (id === "openrouter") settings.openrouterApiKey = "";
  if (id === "ollama") settings.ollamaBaseUrlCredentials = "";
  if (id === "openai-compatible") {
    settings.openaiCompatibleApiKey = "";
    settings.openaiCompatibleBaseUrlCredentials = "";
  }
  return true;
}

/** Find the one profile a person or the agent named. */
export function profileByName(settings: AgenticChatSettings, name: string): ProfileSummary | undefined {
  const wanted = cleanProfileName(name).toLowerCase();
  const profiles = listProfiles(settings);
  const matches = profiles.filter((profile) => profile.name.toLowerCase() === wanted);
  if (matches.length > 1) return undefined;
  return matches[0] ?? profiles.find((profile) => profile.id === wanted);
}
