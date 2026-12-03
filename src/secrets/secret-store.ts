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
} from "./secret-ids";
import {
  MCP_PROXY_CREDENTIALS_SECRET_ID,
  NETWORK_PROXY_CREDENTIALS_SECRET_ID,
  OBSERVABILITY_PROXY_CREDENTIALS_SECRET_ID,
  splitProxyUserinfo,
} from "../network/proxy";
import {
  OBSERVABILITY_AUTH_HEADER_VALUE_SECRET_ID,
  OBSERVABILITY_LANGFUSE_PUBLIC_KEY_SECRET_ID,
  OBSERVABILITY_LANGFUSE_SECRET_KEY_SECRET_ID,
  type ObservabilitySettings,
} from "../observability/settings";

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

type SettingsSecretSlot = {
  readonly valuePath: readonly string[];
  readonly secretIdPath: readonly string[];
  readonly defaultSecretId: string;
};

export const SETTINGS_SECRET_SLOTS: readonly SettingsSecretSlot[] = [
  {
    valuePath: ["openrouterApiKey"],
    secretIdPath: ["openrouterApiKeySecretId"],
    defaultSecretId: OPENROUTER_API_KEY_SECRET_ID,
  },
  {
    valuePath: ["openaiCompatibleApiKey"],
    secretIdPath: ["openaiCompatibleApiKeySecretId"],
    defaultSecretId: OPENAI_COMPATIBLE_API_KEY_SECRET_ID,
  },
  {
    valuePath: ["web", "searchApiKey"],
    secretIdPath: ["web", "searchApiKeySecretId"],
    defaultSecretId: WEB_SEARCH_API_KEY_SECRET_ID,
  },
  {
    valuePath: ["observability", "langfusePublicKey"],
    secretIdPath: ["observability", "langfusePublicKeySecretId"],
    defaultSecretId: OBSERVABILITY_LANGFUSE_PUBLIC_KEY_SECRET_ID,
  },
  {
    valuePath: ["observability", "langfuseSecretKey"],
    secretIdPath: ["observability", "langfuseSecretKeySecretId"],
    defaultSecretId: OBSERVABILITY_LANGFUSE_SECRET_KEY_SECRET_ID,
  },
  {
    valuePath: ["observability", "authHeaderValue"],
    secretIdPath: ["observability", "authHeaderValueSecretId"],
    defaultSecretId: OBSERVABILITY_AUTH_HEADER_VALUE_SECRET_ID,
  },
  // Proxy userinfo (#471): settingsForStorage moves it out of the URL first.
  {
    valuePath: ["network", "proxyCredentials"],
    secretIdPath: ["network", "proxyCredentialsSecretId"],
    defaultSecretId: NETWORK_PROXY_CREDENTIALS_SECRET_ID,
  },
  {
    valuePath: ["mcp", "proxyCredentials"],
    secretIdPath: ["mcp", "proxyCredentialsSecretId"],
    defaultSecretId: MCP_PROXY_CREDENTIALS_SECRET_ID,
  },
  {
    valuePath: ["observability", "proxyCredentials"],
    secretIdPath: ["observability", "proxyCredentialsSecretId"],
    defaultSecretId: OBSERVABILITY_PROXY_CREDENTIALS_SECRET_ID,
  },
];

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
  "openrouterApiKey" | "openaiCompatibleApiKey"
> & {
  network: WithoutPlaintext<NetworkSettings, "proxyCredentials">;
  web: WithoutPlaintext<WebSettings, "searchApiKey">;
  observability: WithoutPlaintext<
    ObservabilitySettings,
    "langfusePublicKey" | "langfuseSecretKey" | "authHeaderValue" | "proxyCredentials"
  >;
  mcp: WithoutPlaintext<McpSettings, "proxyCredentials">;
  // Optional: pre-S7 data.json predates client-owned plugin server state.
  plugins: Omit<PluginSettings, "mcpState"> & { mcpState?: Record<string, PersistedMcpServerState> };
};

export function hydrateSettingsSecrets(settings: AgenticChatSettings, store: SecretStore): void {
  ensureSecretRefs(settings);
  for (const slot of SETTINGS_SECRET_SLOTS) hydrateSettingsSecretSlot(settings, slot, store);
  for (const [id, state] of Object.entries(settings.plugins.mcpState ?? {})) hydrateMcpRecordSecrets(id, state, store);
}

export function settingsForStorage(settings: AgenticChatSettings, store: SecretStore): PersistedSettings {
  ensureSecretRefs(settings);
  takeProxyUserinfo(settings);
  // Clone as runtime shape; every plaintext key is deleted below before the
  // PersistedSettings cast at return, so the cast is covered by construction.
  const stored: AgenticChatSettings = cloneSettings(settings);
  for (const slot of SETTINGS_SECRET_SLOTS) storeSettingsSecretSlot(settings, stored, slot, store);
  for (const [id, state] of Object.entries(settings.plugins.mcpState ?? {})) {
    const storedState = stored.plugins.mcpState?.[id];
    if (storedState) storeMcpRecordSecrets(id, state, storedState, store);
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
    const { url, userinfo } = splitProxyUserinfo(proxy.proxyUrl.trim());
    proxy.proxyUrl = url;
    if (userinfo) proxy.proxyCredentials = userinfo;
    if (!url.trim()) proxy.proxyCredentials = "";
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
  store.setSecret(secretId, raw.trim());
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
  store.setSecret(stringAt(runtime, slot.secretIdPath), raw.trim());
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
