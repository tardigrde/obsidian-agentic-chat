import { THINKING_CHOICE_ORDER, type ThinkingChoice } from "./constants";
import { DEFAULT_OLLAMA_BASE_URL, DEFAULT_OPENAI_COMPATIBLE_BASE_URL, OPENAI_COMPATIBLE_API_FORMATS, type OpenAICompatibleApiFormat } from "./llm/model-urls";
import { healApiFormat, PROVIDERS, type ProviderId } from "./llm/models";
import { defineOwnValue, isRecord } from "./utils/records";

/**
 * Model profiles (#673): the stored shape and its on-load heal. A profile is one
 * provider setup with a name. The three setups of 1.x (one per provider) are the
 * starting profiles: their ids are the provider ids and their values stay in the
 * flat settings keys, so an older build still reads them. Every other profile is
 * an entry of `settings.profiles`. Reading and editing: profile-settings.ts.
 */

export interface ModelProfile {
  name: string;
  provider: ProviderId;
  /** Unused by OpenRouter. */
  baseUrl: string;
  /** Runtime-only `user:pass` moved out of the URL; kept in secret storage. */
  baseUrlCredentials: string;
  apiFormat: OpenAICompatibleApiFormat;
  /** Runtime-only key; kept in secret storage under an id derived from the profile id. */
  apiKey: string;
  model: string;
  /** OpenAI-compatible only; 0 = auto-detect. */
  contextWindow: number;
  thinkingLevel: ThinkingChoice;
}

/** What `settings.profiles` keeps for a starting profile: only what the flat keys cannot say. */
export interface StartingProfileEntry {
  name?: string;
  deleted?: boolean;
  thinkingLevel?: ThinkingChoice;
}

export type StoredProfiles = Record<string, ModelProfile | StartingProfileEntry>;

/** Far below any limit of the settings tab; keeps the picker and errors readable. */
export const MAX_PROFILE_NAME = 60;

/**
 * An id names the profile's secrets, and secret ids are lowercased and cleaned:
 * only an id that survives that unchanged is safe from sharing another profile's key.
 */
const PROFILE_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export function isStartingProfileId(id: string): id is ProviderId {
  return (PROVIDERS as readonly string[]).includes(id);
}

/** A profile this build can use. An entry from a newer build (another provider or API format) is kept but not used. */
export function isModelProfile(id: string, entry: unknown): entry is ModelProfile {
  return (
    !isStartingProfileId(id) &&
    PROFILE_ID.test(id) &&
    isRecord(entry) &&
    (PROVIDERS as readonly unknown[]).includes(entry.provider) &&
    (entry.apiFormat === undefined || (OPENAI_COMPATIBLE_API_FORMATS as readonly unknown[]).includes(entry.apiFormat))
  );
}

/** One line, trimmed, capped. */
export function cleanProfileName(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_PROFILE_NAME).trim();
}

export function defaultProfileBaseUrl(provider: ProviderId): string {
  if (provider === "ollama") return DEFAULT_OLLAMA_BASE_URL;
  return provider === "openai-compatible" ? DEFAULT_OPENAI_COMPATIBLE_BASE_URL : "";
}

function textOr(raw: unknown, fallback: string): string {
  return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}

function healModelProfile(raw: ModelProfile): ModelProfile {
  const stored = raw as unknown as Record<string, unknown>;
  const contextWindow = stored.contextWindow;
  return {
    // Keys of a newer build stay.
    ...stored,
    name: cleanProfileName(textOr(stored.name, "Profile")),
    provider: raw.provider,
    baseUrl: textOr(stored.baseUrl, defaultProfileBaseUrl(raw.provider)),
    baseUrlCredentials: "",
    apiFormat: healApiFormat(stored.apiFormat),
    apiKey: "",
    model: textOr(stored.model, ""),
    contextWindow: typeof contextWindow === "number" && contextWindow > 0 && Number.isFinite(contextWindow) ? Math.round(contextWindow) : 0,
    thinkingLevel: THINKING_CHOICE_ORDER.find((level) => level === stored.thinkingLevel) ?? "default",
  };
}

export const DEFAULT_STARTING_PROFILE_NAMES: Readonly<Record<ProviderId, string>> = {
  openrouter: "OpenRouter",
  ollama: "Ollama (local)",
  "openai-compatible": "OpenAI-compatible",
};

function uniqueProfileName(base: string, seen: Set<string>): string {
  let name = base;
  let count = 1;
  while (seen.has(name.toLowerCase())) {
    count += 1;
    const suffix = ` ${count}`;
    name = `${base.slice(0, MAX_PROFILE_NAME - suffix.length)}${suffix}`;
  }
  seen.add(name.toLowerCase());
  return name;
}

/** Heal the stored map. An entry this build does not understand is kept as it is, for the build that wrote it. */
export function healProfiles(raw: unknown): StoredProfiles {
  const healed: StoredProfiles = {};
  if (!isRecord(raw)) return healed;
  const seenNames = new Set<string>();
  for (const id of PROVIDERS) {
    const entry = Object.prototype.hasOwnProperty.call(raw, id) ? raw[id] : undefined;
    if (isRecord(entry) && entry.deleted === true) continue;
    const customName = isRecord(entry) && typeof entry.name === "string" ? cleanProfileName(entry.name) : "";
    seenNames.add((customName || DEFAULT_STARTING_PROFILE_NAMES[id]).toLowerCase());
  }
  for (const [id, entry] of Object.entries(raw)) {
    if (isModelProfile(id, entry)) {
      const profile = healModelProfile(entry);
      profile.name = uniqueProfileName(profile.name, seenNames);
      defineOwnValue(healed, id, profile);
    } else {
      defineOwnValue(healed, id, entry);
    }
  }
  return healed;
}
