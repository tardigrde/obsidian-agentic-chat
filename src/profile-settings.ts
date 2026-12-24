import { NO_API_KEY_PLACEHOLDER } from "./constants";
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
import { activeModelConfig, activeModelId, apiKeyForProvider, PROVIDER_LABELS, type AgenticChatSettings } from "./settings-schema";
import { isRecord } from "./utils/records";
import { splitUrlUserinfo, trimTrailingChar } from "./utils/url";

/**
 * Reading and editing model profiles (#673). Code that needs "the settings" of
 * one chat asks for {@link settingsForProfile}: the same settings object with
 * that profile's setup in the flat provider keys.
 */

export interface ProfileSummary {
  id: string;
  name: string;
  provider: ProviderId;
  isDefault: boolean;
}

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

/**
 * The settings as one profile sees them: a copy whose flat provider keys hold
 * that profile's setup. Undefined when the profile does not exist. Read-only:
 * a write to the copy is lost.
 */
export function settingsForProfile(settings: AgenticChatSettings, id: string): AgenticChatSettings | undefined {
  if (!hasProfile(settings, id)) return undefined;
  if (isStartingProfileId(id)) return { ...settings, provider: id };
  const profile = customProfile(settings, id);
  if (!profile) return undefined;
  const view: AgenticChatSettings = { ...settings, provider: profile.provider, thinkingLevel: profile.thinkingLevel };
  if (profile.provider === "openrouter") {
    view.openrouterApiKey = profile.apiKey;
    view.openrouterModel = profile.model;
  } else if (profile.provider === "ollama") {
    view.ollamaBaseUrl = profile.baseUrl;
    view.ollamaBaseUrlCredentials = profile.baseUrlCredentials;
    view.ollamaModel = profile.model;
  } else {
    view.openaiCompatibleBaseUrl = profile.baseUrl;
    view.openaiCompatibleBaseUrlCredentials = profile.baseUrlCredentials;
    view.openaiCompatibleApiFormat = profile.apiFormat;
    view.openaiCompatibleApiKey = profile.apiKey;
    view.openaiCompatibleModel = profile.model;
    view.openaiCompatibleContextWindow = profile.contextWindow;
  }
  return view;
}

/** The model config of a profile, for its own model or another one. */
export function profileModelConfig(settings: AgenticChatSettings, id: string, modelId?: string): ModelConfig | undefined {
  const view = settingsForProfile(settings, id);
  if (!view) return undefined;
  return { ...activeModelConfig(view), profileId: id, modelId: modelId ?? activeModelId(view) };
}

/** A profile's own key, or undefined when it has none (or does not exist). */
export function apiKeyForProfile(settings: AgenticChatSettings, id: string): string | undefined {
  const view = settingsForProfile(settings, id);
  return view && apiKeyForProvider(view, view.provider);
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
 * The key for a background question to a gateway: of the profile that asks, or
 * else of any profile with exactly that base URL, a real key first.
 */
export function apiKeyForGateway(settings: AgenticChatSettings, provider: ProviderId, baseUrl: string, profileId?: string): string | undefined {
  // Ollama is asked at its root, and streams through `<root>/v1`.
  const target = plainBaseUrl(provider === "ollama" ? `${trimTrailingChar(baseUrl, "/").replace(/\/v1$/i, "")}/v1` : baseUrl);
  let keyless: string | undefined;
  for (const id of [...(profileId ? [profileId] : []), ...profileIds(settings)]) {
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
  const source = settingsForProfile(settings, sourceId);
  if (!source) return undefined;
  const name = `${profileName(settings, sourceId) ?? "Profile"} copy`;
  const id = addProfile(settings, source.provider);
  const copy = settings.profiles[id] as ModelProfile;
  const baseUrls: Record<ProviderId, string> = { openrouter: "", ollama: source.ollamaBaseUrl, "openai-compatible": source.openaiCompatibleBaseUrl };
  const baseUrl = splitUrlUserinfo(baseUrls[source.provider]).url;
  settings.profiles[id] = {
    ...copy,
    name: freeName(settings, name),
    baseUrl,
    apiFormat: source.openaiCompatibleApiFormat,
    model: activeModelId(source),
    contextWindow: source.provider === "openai-compatible" ? source.openaiCompatibleContextWindow : 0,
    thinkingLevel: source.thinkingLevel,
  };
  return id;
}

/** The flat keys that hold one profile's setup; {@link editProfileSetup} moves them for a custom profile. */
const PROFILE_SETUP_KEYS: ReadonlySet<string> = new Set([
  "openrouterApiKey",
  "openrouterModel",
  "ollamaBaseUrl",
  "ollamaBaseUrlCredentials",
  "ollamaModel",
  "openaiCompatibleBaseUrl",
  "openaiCompatibleBaseUrlCredentials",
  "openaiCompatibleApiFormat",
  "openaiCompatibleApiKey",
  "openaiCompatibleModel",
  "openaiCompatibleContextWindow",
]);

export function isProfileSetupKey(key: string): boolean {
  return PROFILE_SETUP_KEYS.has(key);
}

/**
 * Edit one profile's setup through the flat keys, the way the settings rows
 * name them. A starting profile is edited in place; for a custom one the flat
 * keys of its view are copied back into its own entry.
 */
export function editProfileSetup(settings: AgenticChatSettings, id: string, edit: (target: AgenticChatSettings) => void): boolean {
  if (!hasProfile(settings, id)) return false;
  if (isStartingProfileId(id)) {
    edit(settings);
    return true;
  }
  const view = settingsForProfile(settings, id);
  const profile = customProfile(settings, id);
  if (!view || !profile) return false;
  edit(view);
  profile.thinkingLevel = view.thinkingLevel;
  if (profile.provider === "openrouter") {
    profile.apiKey = view.openrouterApiKey;
    profile.model = view.openrouterModel;
  } else if (profile.provider === "ollama") {
    profile.baseUrl = view.ollamaBaseUrl;
    profile.baseUrlCredentials = view.ollamaBaseUrlCredentials;
    profile.model = view.ollamaModel;
  } else {
    profile.baseUrl = view.openaiCompatibleBaseUrl;
    profile.baseUrlCredentials = view.openaiCompatibleBaseUrlCredentials;
    profile.apiFormat = view.openaiCompatibleApiFormat;
    profile.apiKey = view.openaiCompatibleApiKey;
    profile.model = view.openaiCompatibleModel;
    profile.contextWindow = view.openaiCompatibleContextWindow;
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
