import { deprecated } from "../deprecations";
import type { App } from "obsidian";
import type { AgenticChatSettings } from "../settings-schema";
import type { NetworkSettings, WebSettings } from "../settings-schema";
import type { McpOAuthSettings, McpServerState, McpSettings } from "../mcp/settings";
import type { PluginSettings } from "../plugins/settings";
import {
  MCP_SECRET_SLOTS,
  OPENAI_COMPATIBLE_API_KEY_SECRET_ID,
  OPENROUTER_API_KEY_SECRET_ID,
  WEB_SEARCH_API_KEY_SECRET_ID,
  ensureMcpScopeRefs,
  legacySecretId,
  mcpSecretId,
  normalizeSecretId,
  profileSecretId,
} from "./secret-ids";
import { isModelProfile, type ModelProfile, type StartingProfileEntry } from "../profiles";
import { sameUrlOrigin, splitUrlUserinfo } from "../utils/url";
import type { ObservabilitySettings } from "../observability/settings";
import { type SecretSlot, restorePreservedSettingValues, secretSlotsFrom } from "../settings-engine";
import { SETTINGS_SPEC } from "../settings-spec";

export {
  MCP_SECRET_SLOTS,
  OPENAI_COMPATIBLE_API_KEY_SECRET_ID,
  OPENROUTER_API_KEY_SECRET_ID,
  WEB_SEARCH_API_KEY_SECRET_ID,
  legacySecretId,
  mcpSecretId,
  normalizeSecretId,
};

export interface SecretStore {
  getSecret(id: string): string;
  setSecret(id: string, value: string): void;
  deleteSecret(id: string): void;
}

export class ObsidianSecretStore implements SecretStore {
  constructor(private readonly app: App) {}

  getSecret(id: string): string {
    const normalized = normalizeSecretId(id);
    const value = this.app.secretStorage.getSecret(normalized) ?? "";
    if (value) return value;
    // Pre-plugins ids were truncated to 120 chars instead of hashed, so a long
    // id stored under the old scheme resolves differently. Copy a hit to the
    // current id: 2.0 drops this read. The old copy stays for older versions.
    const legacy = legacySecretId(id);
    const old = legacy === normalized ? "" : (this.app.secretStorage.getSecret(legacy) ?? "");
    if (old) {
      deprecated("secrets-legacy-long-ids");
      this.app.secretStorage.setSecret(normalized, old);
    }
    return old;
  }

  setSecret(id: string, value: string): void {
    this.app.secretStorage.setSecret(normalizeSecretId(id), value);
  }

  deleteSecret(id: string): void {
    const normalized = normalizeSecretId(id);
    this.app.secretStorage.setSecret(normalized, "");
    const legacy = legacySecretId(id);
    if (legacy !== normalized) this.app.secretStorage.setSecret(legacy, "");
  }
}

export class MemorySecretStore implements SecretStore {
  readonly secrets = new Map<string, string>();

  getSecret(id: string): string {
    const normalized = normalizeSecretId(id);
    const value = this.secrets.get(normalized) ?? "";
    if (value) return value;
    const legacy = legacySecretId(id);
    const old = legacy === normalized ? "" : (this.secrets.get(legacy) ?? "");
    if (old) {
      deprecated("secrets-legacy-long-ids");
      this.secrets.set(normalized, old);
    }
    return old;
  }

  setSecret(id: string, value: string): void {
    this.secrets.set(normalizeSecretId(id), value);
  }

  deleteSecret(id: string): void {
    const normalized = normalizeSecretId(id);
    this.secrets.delete(normalized);
    const legacy = legacySecretId(id);
    if (legacy !== normalized) this.secrets.delete(legacy);
  }
}

type SettingsSecretSlot = SecretSlot;

/**
 * Every settings secret with its id field and default id. Built from the
 * settings schema (settings-spec.ts `secret` and `secretId` fields), so the
 * load, the save, and the defaults read one list. Proxy userinfo (#471):
 * settingsForStorage moves it out of the URL before these slots run.
 */
export const SETTINGS_SECRET_SLOTS: readonly SettingsSecretSlot[] = secretSlotsFrom(SETTINGS_SPEC);

/** Settings scopes whose `proxyUrl` may carry `user:pass@` the user typed. */
const PROXY_SCOPES = ["network", "mcp", "observability"] as const;

/** Omit plaintext secret keys from a settings shape; persisted JSON must never carry them. */
type WithoutPlaintext<T, K extends keyof T> = Omit<T, K>;

export type PersistedMcpOAuthSettings = WithoutPlaintext<
  McpOAuthSettings,
  "clientSecret" | "accessToken" | "refreshToken"
>;
export type PersistedMcpServerState = WithoutPlaintext<McpServerState, "authHeaderValue"> & {
  oauth: PersistedMcpOAuthSettings;
};

/**
 * Persisted data.json shape: same as runtime settings but every plaintext
 * secret key is omitted entirely (never `""`). Do NOT use as runtime
 * `AgenticChatSettings` — omitted keys would throw on `.trim()`. Only
 * `saveData` consumes this; runtime always goes through `mergeSettings` +
 * `hydrateSettingsSecrets`.
 */
export type PersistedSettings = WithoutPlaintext<
  AgenticChatSettings,
  | "openrouterApiKey"
  | "openaiCompatibleApiKey"
  | "ollamaBaseUrlCredentials"
  | "openaiCompatibleBaseUrlCredentials"
> & {
  network: WithoutPlaintext<NetworkSettings, "proxyCredentials">;
  web: WithoutPlaintext<WebSettings, "searchApiKey" | "searxngUrlCredentials">;
  observability: WithoutPlaintext<
    ObservabilitySettings,
    "langfusePublicKey" | "langfuseSecretKey" | "authHeaderValue" | "proxyCredentials" | "endpointCredentials"
  >;
  mcp: WithoutPlaintext<McpSettings, "proxyCredentials">;
  // Optional: pre-S7 data.json predates client-owned plugin server state.
  plugins: Omit<PluginSettings, "mcpState"> & { mcpState?: Record<string, PersistedMcpServerState> };
  // Optional: a data.json from before 1.7 has no profiles.
  profiles?: Record<string, WithoutPlaintext<ModelProfile, "apiKey" | "baseUrlCredentials"> | StartingProfileEntry>;
};

export function hydrateSettingsSecrets(settings: AgenticChatSettings, store: SecretStore): void {
  ensureSecretRefs(settings);
  for (const slot of SETTINGS_SECRET_SLOTS) hydrateSettingsSecretSlot(settings, slot, store);
  for (const [id, state] of Object.entries(settings.plugins.mcpState ?? {})) hydrateMcpRecordSecrets(id, state, store);
  for (const [id, profile] of Object.entries(settings.profiles)) {
    if (!isModelProfile(id, profile)) continue;
    for (const slot of PROFILE_SECRET_SLOTS) hydrateSecretSlot(profile, slot.key, profileSecretId(id, slot.kind), store);
  }
}

/** The secrets of a model profile; their ids derive from the profile id. */
export const PROFILE_SECRET_SLOTS = [
  { key: "apiKey", kind: "api-key" },
  { key: "baseUrlCredentials", kind: "base-url-credentials" },
] as const;

/** Forget the secrets of a deleted profile. */
export function clearProfileSecrets(profileId: string, store: SecretStore): void {
  for (const slot of PROFILE_SECRET_SLOTS) store.deleteSecret(profileSecretId(profileId, slot.kind));
}

export function settingsForStorage(settings: AgenticChatSettings, store: SecretStore): PersistedSettings {
  ensureSecretRefs(settings);
  takeProxyUserinfo(settings);
  takeUrlCredentials(settings);
  // Clone as runtime shape; every plaintext key is deleted below before the
  // PersistedSettings cast at return, so the cast is covered by construction.
  const stored: AgenticChatSettings = cloneSettings(settings);
  restorePreservedSettingValues(settings, stored);
  for (const slot of SETTINGS_SECRET_SLOTS) storeSettingsSecretSlot(settings, stored, slot, store);
  for (const [id, state] of Object.entries(settings.plugins.mcpState ?? {})) {
    const storedState = stored.plugins.mcpState?.[id];
    if (storedState) storeMcpRecordSecrets(id, state, storedState, store);
  }
  for (const [id, profile] of Object.entries(settings.profiles)) {
    if (!isModelProfile(id, profile)) continue;
    const output = stored.profiles[id] as unknown as Record<string, unknown>;
    for (const slot of PROFILE_SECRET_SLOTS) storeSecretSlot(profile, output, slot.key, profileSecretId(id, slot.kind), store);
  }
  return stored;
}

/**
 * Move `user:pass@` out of each proxy URL into its runtime credentials slot,
 * which the secret slots below then persist to secret storage. Runs on every
 * save, so it covers the settings UI and the one-time on-load rewrite of an
 * older data.json alike (#471). A URL without userinfo keeps the stored
 * credentials; an empty URL forgets them.
 */
function takeProxyUserinfo(settings: AgenticChatSettings): void {
  for (const scope of PROXY_SCOPES) {
    const proxy = settings[scope];
    if (!proxy || typeof proxy.proxyUrl !== "string") continue;
    const { url, userinfo } = splitUrlUserinfo(proxy.proxyUrl.trim());
    proxy.proxyUrl = url;
    if (userinfo) proxy.proxyCredentials = userinfo;
    if (!url.trim()) proxy.proxyCredentials = "";
  }
}

/** Settings URL fields whose `user:pass@` moves to secret storage like a proxy URL. */
const URL_CREDENTIAL_FIELDS = [
  { url: ["ollamaBaseUrl"], credentials: ["ollamaBaseUrlCredentials"] },
  { url: ["openaiCompatibleBaseUrl"], credentials: ["openaiCompatibleBaseUrlCredentials"] },
  { url: ["web", "searxngUrl"], credentials: ["web", "searxngUrlCredentials"] },
  { url: ["observability", "endpoint"], credentials: ["observability", "endpointCredentials"] },
] as const;

function takeUrlCredentials(settings: AgenticChatSettings): void {
  for (const field of URL_CREDENTIAL_FIELDS) {
    const raw = readPath(settings, field.url);
    if (typeof raw !== "string") continue;
    const { url, userinfo } = splitUrlUserinfo(raw.trim());
    writePath(settings, field.url, url);
    if (userinfo) writePath(settings, field.credentials, userinfo);
    if (!url.trim()) writePath(settings, field.credentials, "");
  }
  for (const [id, profile] of Object.entries(settings.profiles)) {
    if (!isModelProfile(id, profile)) continue;
    const { url, userinfo } = splitUrlUserinfo(profile.baseUrl.trim());
    profile.baseUrl = url;
    if (userinfo) profile.baseUrlCredentials = userinfo;
    if (!url.trim()) profile.baseUrlCredentials = "";
  }
}

interface OriginSecretBinding {
  readonly urlPath: readonly string[];
  readonly secretValuePaths: ReadonlyArray<{ readonly valuePath: readonly string[]; readonly secretIdPath: readonly string[] }>;
}

const ORIGIN_SECRET_BINDINGS: readonly OriginSecretBinding[] = [
  {
    urlPath: ["ollamaBaseUrl"],
    secretValuePaths: [{ valuePath: ["ollamaBaseUrlCredentials"], secretIdPath: ["ollamaBaseUrlCredentialsSecretId"] }],
  },
  {
    urlPath: ["openaiCompatibleBaseUrl"],
    secretValuePaths: [
      { valuePath: ["openaiCompatibleApiKey"], secretIdPath: ["openaiCompatibleApiKeySecretId"] },
      { valuePath: ["openaiCompatibleBaseUrlCredentials"], secretIdPath: ["openaiCompatibleBaseUrlCredentialsSecretId"] },
    ],
  },
  {
    urlPath: ["network", "proxyUrl"],
    secretValuePaths: [{ valuePath: ["network", "proxyCredentials"], secretIdPath: ["network", "proxyCredentialsSecretId"] }],
  },
  {
    urlPath: ["mcp", "proxyUrl"],
    secretValuePaths: [{ valuePath: ["mcp", "proxyCredentials"], secretIdPath: ["mcp", "proxyCredentialsSecretId"] }],
  },
  {
    urlPath: ["observability", "proxyUrl"],
    secretValuePaths: [{ valuePath: ["observability", "proxyCredentials"], secretIdPath: ["observability", "proxyCredentialsSecretId"] }],
  },
  {
    urlPath: ["web", "searxngUrl"],
    secretValuePaths: [{ valuePath: ["web", "searxngUrlCredentials"], secretIdPath: ["web", "searxngUrlCredentialsSecretId"] }],
  },
  {
    urlPath: ["observability", "endpoint"],
    secretValuePaths: [
      { valuePath: ["observability", "endpointCredentials"], secretIdPath: ["observability", "endpointCredentialsSecretId"] },
      { valuePath: ["observability", "authHeaderValue"], secretIdPath: ["observability", "authHeaderValueSecretId"] },
      { valuePath: ["observability", "langfusePublicKey"], secretIdPath: ["observability", "langfusePublicKeySecretId"] },
      { valuePath: ["observability", "langfuseSecretKey"], secretIdPath: ["observability", "langfuseSecretKeySecretId"] },
    ],
  },
];

/** A field that had no URL before has no server its credentials belong to. */
function movedToOtherOrigin(previousUrl: string, nextUrl: string): boolean {
  return previousUrl.trim() !== "" && !sameUrlOrigin(previousUrl.trim(), nextUrl.trim());
}

/** An OpenRouter profile has no URL of its own, but its key does belong to a server. */
function serverOf(profile: ModelProfile): string {
  return profile.provider === "openrouter" ? "https://openrouter.ai" : profile.baseUrl;
}

/**
 * When an external data.json reload changes a server URL's origin, drop the
 * credentials that belonged to the previous origin instead of attaching them
 * to the new destination.
 */
export function clearChangedOriginSecrets(
  previous: AgenticChatSettings,
  next: AgenticChatSettings,
  store: SecretStore,
): void {
  ensureSecretRefs(next);
  for (const binding of ORIGIN_SECRET_BINDINGS) {
    if (!movedToOtherOrigin(stringAt(previous, binding.urlPath), stringAt(next, binding.urlPath))) continue;
    for (const pair of binding.secretValuePaths) {
      writePath(next, pair.valuePath, "");
      const secretId = stringAt(next, pair.secretIdPath).trim();
      if (secretId) store.deleteSecret(secretId);
    }
  }
  for (const [id, nextProfile] of Object.entries(next.profiles)) {
    if (!isModelProfile(id, nextProfile)) continue;
    const prevEntry = Object.prototype.hasOwnProperty.call(previous.profiles, id) ? previous.profiles[id] : undefined;
    if (!isModelProfile(id, prevEntry) || !movedToOtherOrigin(serverOf(prevEntry), serverOf(nextProfile))) continue;
    nextProfile.baseUrlCredentials = "";
    nextProfile.apiKey = "";
    clearProfileSecrets(id, store);
  }
}

export function ensureSecretRefs(settings: AgenticChatSettings): void {
  for (const slot of SETTINGS_SECRET_SLOTS) {
    if (!stringAt(settings, slot.secretIdPath).trim()) writePath(settings, slot.secretIdPath, slot.defaultSecretId);
  }
  for (const [id, state] of Object.entries(settings.plugins.mcpState ?? {})) ensureMcpStateSecretRefs(id, state);
}

export function ensureMcpStateSecretRefs(id: string, state: McpServerState): void {
  ensureMcpRecordSecretRefs(id, state);
}

function ensureMcpRecordSecretRefs(id: string, record: McpServerState): void {
  ensureMcpScopeRefs(id, record, "server");
  ensureMcpScopeRefs(id, record.oauth, "oauth");
}

function hydrateMcpRecordSecrets(id: string, record: McpServerState, store: SecretStore): void {
  ensureMcpRecordSecretRefs(id, record);
  hydrateMcpScopeSecrets(record, "server", store);
  hydrateMcpScopeSecrets(record.oauth, "oauth", store);
}

function hydrateMcpScopeSecrets(
  record: McpOAuthSettings | McpServerState,
  scope: "server" | "oauth",
  store: SecretStore,
): void {
  const target = record as unknown as Record<string, string>;
  for (const slot of MCP_SECRET_SLOTS) {
    if (slot.scope !== scope) continue;
    hydrateSecretSlot(target, slot.valueKey, target[slot.secretIdKey], store);
  }
}

function storeMcpRecordSecrets(
  id: string,
  runtime: McpServerState,
  stored: PersistedMcpServerState,
  store: SecretStore,
): void {
  ensureMcpRecordSecretRefs(id, runtime);
  storeMcpScopeSecrets(runtime, stored, "server", store);
  storeMcpScopeSecrets(runtime.oauth, stored.oauth, "oauth", store);
}

function storeMcpScopeSecrets(
  runtime: McpOAuthSettings | McpServerState,
  stored: PersistedMcpOAuthSettings | PersistedMcpServerState,
  scope: "server" | "oauth",
  store: SecretStore,
): void {
  const target = runtime as unknown as Record<string, string>;
  const output = stored as unknown as Record<string, unknown>;
  for (const slot of MCP_SECRET_SLOTS) {
    if (slot.scope !== scope) continue;
    output[slot.secretIdKey] = target[slot.secretIdKey];
    storeSecretSlot(target, output, slot.valueKey, target[slot.secretIdKey], store);
  }
}

function hydrateSecretSlot<T extends Record<K, string>, K extends string>(
  target: T,
  key: K,
  secretId: string,
  store: SecretStore,
): void {
  if (typeof target[key] === "string" && target[key].trim()) return;
  const stored = store.getSecret(secretId).trim();
  if (stored) target[key] = stored as T[K];
}

function storeSecretSlot<TRuntime, K extends Extract<keyof TRuntime, string>>(
  runtime: TRuntime,
  stored: Record<string, unknown>,
  key: K,
  secretId: string,
  store: SecretStore,
): void {
  const raw: unknown = (runtime as Record<string, unknown>)[key];
  // Absent (non-string) runtime value must not wipe a good secret: with JSON
  // omission there is no persisted backup. Only an explicit "" clears.
  if (typeof raw !== "string") {
    delete stored[key];
    return;
  }
  // An explicit "" is Forget: delete both the current and the legacy id, or a
  // reload reads the legacy copy back (A09-M10).
  if (raw.trim()) store.setSecret(secretId, raw.trim());
  else store.deleteSecret(secretId);
  delete stored[key];
}

function hydrateSettingsSecretSlot(settings: AgenticChatSettings, slot: SettingsSecretSlot, store: SecretStore): void {
  if (stringAt(settings, slot.valuePath).trim()) return;
  const stored = store.getSecret(stringAt(settings, slot.secretIdPath)).trim();
  if (stored) writePath(settings, slot.valuePath, stored);
}

function storeSettingsSecretSlot(
  runtime: AgenticChatSettings,
  stored: AgenticChatSettings,
  slot: SettingsSecretSlot,
  store: SecretStore,
): void {
  const raw = readPath(runtime, slot.valuePath);
  // Absent (non-string) runtime value must not wipe a good secret (see storeSecretSlot).
  if (typeof raw !== "string") {
    deletePath(stored, slot.valuePath);
    return;
  }
  // Same Forget rule as the MCP slots: "" clears the legacy id too (A09-M10).
  if (raw.trim()) store.setSecret(stringAt(runtime, slot.secretIdPath), raw.trim());
  else store.deleteSecret(stringAt(runtime, slot.secretIdPath));
  deletePath(stored, slot.valuePath);
}

function stringAt(root: unknown, path: readonly string[]): string {
  const value = readPath(root, path);
  return typeof value === "string" ? value : "";
}

function readPath(root: unknown, path: readonly string[]): unknown {
  let current = root;
  for (const segment of path) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function writePath(root: unknown, path: readonly string[], value: string): void {
  const parent = parentOf(root, path);
  if (!parent) return;
  parent[path[path.length - 1]] = value;
}

function deletePath(root: unknown, path: readonly string[]): void {
  const parent = parentOf(root, path);
  if (!parent) return;
  delete parent[path[path.length - 1]];
}

function parentOf(root: unknown, path: readonly string[]): Record<string, unknown> | undefined {
  if (!root || typeof root !== "object") return undefined;
  let current = root as Record<string, unknown>;
  for (const segment of path.slice(0, -1)) {
    const next = current[segment];
    if (!next || typeof next !== "object") return undefined;
    current = next as Record<string, unknown>;
  }
  return current;
}

function cloneSettings(settings: AgenticChatSettings): AgenticChatSettings {
  return structuredClone(settings);
}
