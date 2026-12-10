import { deprecated } from "./deprecations";
import { THINKING_CHOICE_ORDER, type ThinkingChoice } from "./constants";
import {
  apiFormatFromBaseUrl,
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  DEFAULT_OLLAMA_BASE_URL,
  healApiFormat,
  healProviderId,
  type ModelConfig,
  type OpenAICompatibleApiFormat,
  type PrivacySettings,
  type ProviderId,
} from "./llm/models";
import { healPerToolMap, type ApprovalSettings, DEFAULT_APPROVAL_SETTINGS } from "./agent/approval";

import { isShippedSystemPrompt } from "./agent/past-default-prompts";
import { DEFAULT_SYSTEM_PROMPT } from "./agent/system-prompt";
import { isRecord } from "./utils/records";
import { DEFAULT_PLUGIN_SETTINGS, healPluginMcpState, type PluginSettings } from "./plugins/settings";
import { DEFAULT_PLUGINS_FOLDER } from "./plugins/loader";
import { DEFAULT_MCP_SETTINGS, healMcpSettings, type McpSettings } from "./mcp/settings";
import { WEB_SEARCH_PROVIDERS, type WebSearchProvider } from "./tools/web-search";
import {
  OPENAI_COMPATIBLE_API_KEY_SECRET_ID,
  OPENROUTER_API_KEY_SECRET_ID,
  WEB_SEARCH_API_KEY_SECRET_ID,
} from "./secrets/secret-ids";
import {
  DEFAULT_PROXY_SETTINGS,
  NETWORK_PROXY_CREDENTIALS_SECRET_ID,
  type ProxySettings,
  type StoredProxySettings,
  normalizeNoProxy,
  normalizeProxyUrl,
  proxySecretIdSetting,
} from "./network/proxy";
import { normalizeAllowedHosts } from "./tools/web-allowlist";
import { emptySpendLedger, healSpendLedger, type SpendLedger } from "./agent/spend-ledger";
import {
  DEFAULT_OBSERVABILITY_SETTINGS,
  healObservabilitySettings,
  type ObservabilitySettings,
} from "./observability/settings";

/** The data.json format this build reads and writes. */
export const CURRENT_SETTINGS_VERSION = 1;

/** Sampling defaults that are no longer user settings. */
export const DEFAULT_TEMPERATURE = 0.3;
export const DEFAULT_MAX_TOKENS = 0;
export const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;
export const DEFAULT_MAX_NETWORK_RETRIES = 2;
export const DEFAULT_COMPACTION_THRESHOLD_PERCENT = 80;
export const DEFAULT_WEB_MAX_RESULTS = 5;
export const DEFAULT_WEB_FETCH_CHAR_LIMIT = 10_000;

/** A data.json written by a newer build must never be replaced with defaults. */
export class SettingsVersionError extends Error {
  constructor(readonly version: number) {
    super(
      `Your Agentic Chat settings use format ${version} from a newer version of Agentic Chat, but this build supports ${CURRENT_SETTINGS_VERSION}. ` +
        "Update the plugin to change settings. The file was left unchanged.",
    );
    this.name = "SettingsVersionError";
  }
}

/** Subagents that run at once by default; the rest queue. */
export const DEFAULT_PARALLEL_SUBAGENTS = 10;

export interface AgenticChatSettings {
  /** data.json schema version; see {@link CURRENT_SETTINGS_VERSION}. */
  settingsVersion: number;
  provider: ProviderId;
  /** Secret id in Obsidian secretStorage. */
  openrouterApiKeySecretId: string;
  /**
   * Runtime-only in-memory secret cache, hydrated from Obsidian secretStorage
   * through {@link openrouterApiKeySecretId}. Never persisted: the save path
   * writes it to secretStorage and omits the key from data.json.
   */
  openrouterApiKey: string;
  openrouterModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  openaiCompatibleBaseUrl: string;
  /**
   * Wire format of the OpenAI-compatible gateway (#587): `chat-completions`
   * (`POST /chat/completions`, the default) or `responses` (`POST /responses`)
   * for an endpoint that offers only the Responses shape. A pasted
   * `/responses` or `/chat/completions` base URL switches it (see
   * `apiFormatFromBaseUrl` in llm/models). A 1.x contract: do not rename.
   */
  openaiCompatibleApiFormat: OpenAICompatibleApiFormat;
  /** Secret id in Obsidian secretStorage. */
  openaiCompatibleApiKeySecretId: string;
  /**
   * Runtime-only in-memory secret cache, hydrated from Obsidian secretStorage
   * through {@link openaiCompatibleApiKeySecretId}. Never persisted: the save
   * path writes it to secretStorage and omits the key from data.json.
   */
  openaiCompatibleApiKey: string;
  openaiCompatibleModel: string;
  /**
   * Optional context-window override for the OpenAI-compatible provider. 0 means
   * "auto-detect": try the OpenRouter catalog for the same model slug (exact or
   * confident suffix match), else treat the window as unknown. Unknown windows
   * disable auto-compaction.
   */
  openaiCompatibleContextWindow: number;
  /**
   * Reasoning effort for your messages, set via the composer knob or `/effort`.
   * `default` sends nothing (the provider decides); `off` turns reasoning off.
   */
  thinkingLevel: ThinkingChoice;
  /**
   * Set once the pre-1.2 `off` was read: on OpenAI-compatible and Ollama it was
   * the only choice offered, so it meant "send nothing" and became `default`.
   */
  thinkingDefaultMigrated: boolean;
  privacy: PrivacySettings;
  approval: ApprovalSettings;
  /** Agent Plugins packages loaded from a vault folder. */
  plugins: PluginSettings;
  /**
   * Newline-separated gitignore-style globs the agent may never read or see.
   * Enforced at the tool layer; matched files are invisible, not just denied.
   */
  ignoredGlobs: string;
  /** Background notification preferences (toasts for agent/context/cost signals). */
  notifications: NotificationSettings;
  /** What every conversation has spent, in per-day buckets; the all-conversations cap reads it. */
  spendLedger: SpendLedger;
  /** Auto-compaction: summarize old turns as the context window fills. */
  compaction: CompactionSettings;
  /** Optional plugin-owned HTTP proxy for request paths the plugin controls. */
  network: NetworkSettings;
  /** Open-web access: search + fetch tools. Off by default — sends data off-device. */
  web: WebSettings;
  /** Remote MCP tools over HTTPS Streamable HTTP. Off by default — sends data off-device. */
  mcp: McpSettings;
  /** Optional opt-in OTLP/Langfuse observability export. */
  observability: ObservabilitySettings;
}

/**
 * The global network proxy every plugin-owned request path can inherit.
 * Shape and normalization are shared with the MCP and observability overrides
 * (see {@link ProxySettings}); empty proxyUrl means "no global proxy".
 */
export type NetworkSettings = StoredProxySettings;

export interface WebSettings {
  /**
   * Master egress gate for web search + fetch. Off by default. When off the web
   * tools are not registered at all, so the agent cannot reach the network.
   */
  enabled: boolean;
  /** Search backend. Tavily/Brave need an API key; SearXNG needs an instance URL. */
  searchProvider: WebSearchProvider;
  /** Secret id in Obsidian secretStorage. */
  searchApiKeySecretId: string;
  /**
   * Runtime-only in-memory secret cache, hydrated from Obsidian secretStorage
   * through {@link searchApiKeySecretId}. Never persisted: the save path writes
   * it to secretStorage and omits the key from data.json.
   */
  searchApiKey: string;
  /** Base URL of a self-hosted SearXNG instance (used only when provider is SearXNG). */
  searxngUrl: string;
  /** Comma-separated host suffixes for fetch_url allowlist; empty allows all public hosts. */
  allowedHosts: string;
}

export interface CompactionSettings {
  /** Summarize old turns automatically as the context window fills. */
  enabled: boolean;
}

export interface NotificationSettings {
  /** Master switch for background toasts. Errors always show regardless. */
  enabled: boolean;
  /** Notify once when session cost crosses this USD amount. 0 disables. */
  costAlertUsd: number;
  /** Hard cap: block new turns (and abort the running one) once session cost reaches this USD. 0 disables. */
  costCapUsd: number;
  /** Hard cap on what all conversations together have spent (all time, see spend-ledger.ts). 0 disables. */
  totalCapUsd: number;
}

export const THINKING_LEVELS: ThinkingChoice[] = THINKING_CHOICE_ORDER;

export const DEFAULT_SETTINGS: AgenticChatSettings = {
  settingsVersion: CURRENT_SETTINGS_VERSION,
  provider: "openrouter",
  openrouterApiKeySecretId: OPENROUTER_API_KEY_SECRET_ID,
  openrouterApiKey: "",
  openrouterModel: "deepseek/deepseek-v4.1-flash",
  ollamaBaseUrl: DEFAULT_OLLAMA_BASE_URL,
  ollamaModel: "llama3.1",
  openaiCompatibleBaseUrl: DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  openaiCompatibleApiFormat: "chat-completions",
  openaiCompatibleApiKeySecretId: OPENAI_COMPATIBLE_API_KEY_SECRET_ID,
  openaiCompatibleApiKey: "",
  openaiCompatibleModel: "",
  openaiCompatibleContextWindow: 0,
  thinkingLevel: "default",
  thinkingDefaultMigrated: true,
  // Strongest privacy out of the box: zero data retention, no prompt
  // logging/training, and any fallback provider must also satisfy both.
  privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: true },
  approval: DEFAULT_APPROVAL_SETTINGS,
  plugins: DEFAULT_PLUGIN_SETTINGS,
  ignoredGlobs: "",
  notifications: { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0 },
  spendLedger: emptySpendLedger(),
  compaction: { enabled: true },
  network: {
    ...DEFAULT_PROXY_SETTINGS,
    proxyCredentialsSecretId: NETWORK_PROXY_CREDENTIALS_SECRET_ID,
    proxyCredentials: "",
  },
  web: {
    enabled: false,
    searchProvider: "tavily",
    searchApiKeySecretId: WEB_SEARCH_API_KEY_SECRET_ID,
    searchApiKey: "",
    searxngUrl: "",
    allowedHosts: "",
  },
  mcp: { ...DEFAULT_MCP_SETTINGS },
  observability: DEFAULT_OBSERVABILITY_SETTINGS,
};

/**
 * Numeric leaves the settings UI bounds. A persisted value outside its range is
 * treated like a wrong type and falls back to the default.
 */
const SETTING_NUMBER_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  "notifications.costAlertUsd": [0, Number.POSITIVE_INFINITY],
  "notifications.costCapUsd": [0, Number.POSITIVE_INFINITY],
  "notifications.totalCapUsd": [0, Number.POSITIVE_INFINITY],
};

/** Version of a stored data.json; pre-versioning files are format 1. */
export function settingsVersionOf(stored: unknown): number {
  if (!isRecord(stored)) return 1;
  const version = stored.settingsVersion;
  if (typeof version !== "number" || !Number.isFinite(version)) return 1;
  return Math.trunc(version);
}

/**
 * A URL safe to put in a user-visible notice: drop userinfo, query, and hash,
 * which can carry credentials or tokens. The host and path still identify it.
 */
export function noticeSafeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "(invalid URL)";
  }
}

type SettingsMigration = (stored: Record<string, unknown>) => Record<string, unknown>;

/**
 * Older data.json formats migrate here, one step per version. Empty today:
 * version 1 is the first stamped format.
 */
const SETTINGS_MIGRATIONS: Readonly<Record<number, SettingsMigration>> = {};

/** Merge stored settings over defaults, healing nested objects. */
export function mergeSettings(stored: Partial<AgenticChatSettings> | null | undefined): AgenticChatSettings {
  const version = settingsVersionOf(stored);
  if (version > CURRENT_SETTINGS_VERSION) throw new SettingsVersionError(version);
  const migrated = migrateSettings(stored, version);
  stored = migrated;
  const remaining = dropRetiredSettingKeys(stored);
  stored = remaining;
  const healedMcp = healMcpSettings(sanitizeProxyLeaves(stored?.mcp));
  const healedPlugins = healPluginSettings(stored?.plugins);
  const merged: AgenticChatSettings = {
    ...DEFAULT_SETTINGS,
    ...remaining,
    settingsVersion: CURRENT_SETTINGS_VERSION,
    // Plaintext secret keys are never read from persisted data once loaded;
    // migrateLegacyPlaintextSecrets() moves legacy values to secretStorage
    // before merge, and hydrateSettingsSecrets() fills the runtime cache.
    openrouterApiKey: "",
    openaiCompatibleApiKey: "",
    // Heal enum-like fields so an unknown (or retired ask/plan/agent) value can't break the gate.
    provider: healProvider(stored?.provider),
    thinkingLevel: healThinkingLevel(stored),
    thinkingDefaultMigrated: true,
    openrouterApiKeySecretId: stringSetting(stored?.openrouterApiKeySecretId, OPENROUTER_API_KEY_SECRET_ID),
    openaiCompatibleApiKeySecretId: stringSetting(
      stored?.openaiCompatibleApiKeySecretId,
      OPENAI_COMPATIBLE_API_KEY_SECRET_ID,
    ),
    openaiCompatibleContextWindow: healContextWindow(stored?.openaiCompatibleContextWindow),
    // Heal at the load boundary: a stored format wins; a missing or invalid
    // one is inferred from a pasted-endpoint base URL, else the default (#587).
    openaiCompatibleApiFormat: healApiFormatFromStored(stored?.openaiCompatibleApiFormat, stored?.openaiCompatibleBaseUrl),
    privacy: { ...DEFAULT_SETTINGS.privacy, ...(stored?.privacy ?? {}) },
    approval: keepUnknownKeys(stored?.approval, healApprovalSettings(stored?.approval), ["workingDirs"]),
    notifications: { ...DEFAULT_SETTINGS.notifications, ...stored?.notifications },
    spendLedger: healSpendLedger(stored?.spendLedger),
    compaction: { ...DEFAULT_SETTINGS.compaction, ...stored?.compaction },
    network: keepUnknownKeys(stored?.network, healNetworkSettings(stored?.network)),
    web: {
      ...DEFAULT_SETTINGS.web,
      ...stored?.web,
      // Heal the provider enum so an unknown persisted value can't break search.
      searchProvider: healSearchProvider(stored?.web?.searchProvider),
      searchApiKeySecretId: stringSetting(stored?.web?.searchApiKeySecretId, WEB_SEARCH_API_KEY_SECRET_ID),
      searchApiKey: "",
      allowedHosts: normalizeAllowedHosts(
        typeof stored?.web?.allowedHosts === "string" ? stored.web.allowedHosts : "",
      ),
    },
    mcp: keepUnknownKeys(stored?.mcp, healedMcp, ["servers"]),
    plugins: keepUnknownKeys(stored?.plugins, healedPlugins),
    observability: keepUnknownKeys(
      stored?.observability,
      healObservabilitySettings(sanitizeProxyLeaves(stored?.observability)),
    ),
  };
  // Last pass: a persisted leaf whose type (or UI-bounded number) is invalid
  // falls back to the default, including leaves no dedicated heal covers yet.
  return healPrimitiveLeaves(merged, DEFAULT_SETTINGS);
}

/**
 * Keys a newer 1.x wrote that this build does not know. They are kept, so a
 * downgrade followed by a save does not lose them; the healed known keys win.
 * `retired` keys are dropped on purpose (they have their own notices).
 */
function keepUnknownKeys<T extends object>(stored: unknown, healed: T, retired: readonly string[] = []): T {
  if (!isRecord(stored)) return healed;
  const unknown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stored)) {
    if (!(key in healed) && !retired.includes(key)) unknown[key] = value;
  }
  return { ...unknown, ...healed };
}

function migrateSettings(
  stored: Record<string, unknown> | null | undefined,
  fromVersion: number,
): Record<string, unknown> | null | undefined {
  if (!stored) return stored;
  let migrated = stored;
  for (let version = fromVersion; version < CURRENT_SETTINGS_VERSION; version += 1) {
    const migration = SETTINGS_MIGRATIONS[version];
    if (migration) migrated = migration(migrated);
  }
  return migrated;
}

function stringSetting(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function healThinkingLevel(stored: Partial<AgenticChatSettings> | undefined): ThinkingChoice {
  const value = stored?.thinkingLevel;
  if (typeof value !== "string" || !THINKING_LEVELS.includes(value)) return DEFAULT_SETTINGS.thinkingLevel;
  // Before 1.2 an OpenAI-compatible or Ollama model offered only `off`, which
  // sent nothing. Reading it as `off` now would turn reasoning off for them.
  if (value === "off" && stored?.thinkingDefaultMigrated !== true && (stored?.provider === "openai-compatible" || stored?.provider === "ollama")) {
    deprecated("settings-thinking-off-default");
    return "default";
  }
  return value;
}

/** Keep non-string proxy leaves away from the shared normalizers. */
function sanitizeProxyLeaves<T extends Partial<ProxySettings> | null | undefined>(stored: T): T {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return stored;
  const copy = { ...stored } as T & Record<string, unknown>;
  if (typeof copy.proxyUrl !== "string") copy.proxyUrl = DEFAULT_PROXY_SETTINGS.proxyUrl;
  if (typeof copy.noProxy !== "string") copy.noProxy = DEFAULT_PROXY_SETTINGS.noProxy;
  return copy;
}

/**
 * Walk the default shape and replace every primitive leaf whose stored type is
 * wrong. Numbers outside the UI range fall back too, so a corrupt data.json can
 * never reach the runtime with a value the UI cannot produce.
 */
function healPrimitiveLeaves<T>(value: T, fallback: unknown, path = ""): T {
  // No type to check against: keep the stored value (arrays, null defaults).
  if (Array.isArray(fallback) || fallback === null || fallback === undefined) return value;
  if (fallback && typeof fallback === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return structuredClone(fallback) as T;
    }
    const target = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(fallback as Record<string, unknown>)) {
      target[key] = healPrimitiveLeaves(target[key], child, path ? `${path}.${key}` : key);
    }
    return value;
  }
  if (typeof value !== typeof fallback) return fallback as T;
  if (typeof fallback === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback as T;
    const range = SETTING_NUMBER_RANGES[path];
    if (range && (value < range[0] || value > range[1])) return fallback as T;
  }
  return value;
}

/**
 * Drop retired feature keys (e.g. the removed `projects` workspaces) from the
 * persisted object so a legacy key from an older data.json is neither carried
 * nor re-saved.
 */
function dropRetiredSettingKeys(
  stored: Partial<AgenticChatSettings> | null | undefined,
): Partial<AgenticChatSettings> {
  // A data.json that is not an object (a string, a number) heals to defaults.
  const remaining = structuredClone(isRecord(stored) ? stored : {}) as Record<string, unknown>;
  const retiredKeys = RETIRED_SETTING_KEYS.filter((key) => deleteSettingPath(remaining, key));
  // Make the silent drop of hand-authored config visible (until the next save).
  if (retiredKeys.length > 0) {
    deprecated("settings-retired-keys");
    console.warn(`Agentic chat: dropped retired setting(s): ${retiredKeys.join(", ")}.`);
  }
  return remaining;
}

/** Delete one dotted settings path; true when the leaf existed. */
function deleteSettingPath(target: Record<string, unknown>, key: string): boolean {
  const parts = key.split(".");
  let parent = target;
  for (const part of parts.slice(0, -1)) {
    const next = parent[part];
    if (!next || typeof next !== "object" || Array.isArray(next)) return false;
    parent = next as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (!(leaf in parent)) return false;
  delete parent[leaf];
  return true;
}

/** Retired feature keys removed from persisted data.json on load. */
const RETIRED_SETTING_KEYS = [
  "projects",
  "agentsFolder",
  "enableBuiltinAgents",
  "outputStyle",
  "embeddings",
  "toolBudget",
  "maxTurnsPerPrompt",
  "subagentTimeoutSeconds",
  "mode",
  "temperature",
  "maxTokens",
  "requestTimeoutMs",
  "maxNetworkRetries",
  "systemPrompt",
  "maxParallelSubagents",
  "compaction.thresholdPercent",
  "web.maxResults",
  "web.fetchCharLimit",
] as const;

/**
 * Merge the stored approval policy over the defaults. Unknown legacy keys such as
 * `workingDirs` are dropped so a pre-0.52 data.json loads and the removed scope is
 * never re-saved.
 */
function healApprovalSettings(
  stored: Partial<ApprovalSettings> | null | undefined,
): ApprovalSettings {
  const approval = (stored ?? {}) as Partial<ApprovalSettings> & { workingDirs?: unknown };
  if ("workingDirs" in approval) {
    deprecated("settings-approval-working-dirs");
    console.warn("Agentic chat: dropped retired setting(s): approval.workingDirs.");
  }
  return {
    ...DEFAULT_APPROVAL_SETTINGS,
    ...(approval.mutating === undefined ? {} : { mutating: approval.mutating }),
    perTool: healPerToolMap(approval.perTool),
  };
}

/** Retired persisted mode values (the `mode` key is dropped on load), with the name the user knew them by. */
const RETIRED_MODE_LABELS: Readonly<Record<string, string>> = { plan: "Plan", ask: "Ask", agent: "Agent" };

/**
 * User-facing notices for retired settings that THIS stored data.json still carries
 * and that `mergeSettings` is about to drop or remap. Pure: call it on the raw
 * stored object before the healed settings are saved. Because the healed shape
 * no longer holds these keys, a second load returns nothing.
 */
export function retiredSettingsNotices(stored: unknown): string[] {
  if (!isRecord(stored)) return [];
  const notices: string[] = [];
  const approval = stored.approval;
  if (isRecord(approval) && "workingDirs" in approval) {
    const dirs = Array.isArray(approval.workingDirs)
      ? approval.workingDirs.filter((dir): dir is string => typeof dir === "string" && dir.trim() !== "")
      : [];
    const yours = dirs.length > 0 ? ` Your working directories were: ${dirs.join(", ")}.` : "";
    notices.push(
      `Working directories were removed in this version.${yours} The agent can now read the whole vault without asking. To keep it out of a folder, add it to Settings → Agent → Ignored files.`,
    );
  }
  const mode = stored.mode;
  if (typeof mode === "string" && Object.prototype.hasOwnProperty.call(RETIRED_MODE_LABELS, mode)) {
    notices.push(`${RETIRED_MODE_LABELS[mode]} mode was removed in this version. Agentic Chat now starts in Safe mode.`);
  }
  const systemPrompt = stored.systemPrompt;
  if (
    typeof systemPrompt === "string" &&
    systemPrompt.trim() &&
    systemPrompt.trim() !== DEFAULT_SYSTEM_PROMPT.trim() &&
    !isShippedSystemPrompt(systemPrompt)
  ) {
    notices.push(
      "The custom System prompt setting was removed in this version. It was not copied automatically: " +
        "put the prompt you want in AGENTS.md at the vault root.",
    );
  }
  const style = stored.outputStyle;
  if (typeof style === "string" && style !== "default") {
    notices.push(
      `Output styles were removed in this version. Your "${style}" style no longer applies. Put the style you want in AGENTS.md or in your message.`,
    );
  }
  if (isRecord(stored.embeddings) && stored.embeddings.enabled === true) {
    notices.push("The semantic index was removed in this version. No tool read it. The agent uses vault search.");
  }
  const mcp = stored.mcp;
  if (isRecord(mcp) && Array.isArray(mcp.servers)) {
    for (const server of mcp.servers) {
      if (!isRecord(server) || server.source === "plugin") continue;
      const name = typeof server.name === "string" && server.name.trim() ? server.name.trim() : "Unnamed server";
      const url = typeof server.url === "string" && server.url.trim() ? noticeSafeUrl(server.url.trim()) : "(no URL)";
      notices.push(
        `The MCP server "${name}" (${url}) was not carried over: server endpoints now live in plugin packages. ` +
          "Add it again in Settings → Advanced → MCP.",
      );
    }
  }
  return notices;
}


/**
 * A valid stored API format wins; a missing or invalid one is inferred from
 * the stored base URL (a hand-edited or pre-#587 `data.json` can carry a
 * `/responses` endpoint without the key), else Chat Completions.
 */
function healApiFormatFromStored(value: unknown, baseUrl: unknown): OpenAICompatibleApiFormat {
  if (value === "responses" || value === "chat-completions") return value;
  return (typeof baseUrl === "string" ? apiFormatFromBaseUrl(baseUrl) : undefined) ?? healApiFormat(value);
}

/** Heal the context-window override: 0 = auto-detect, otherwise a positive integer. */
function healContextWindow(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function healNetworkSettings(stored: Partial<NetworkSettings> | null | undefined): NetworkSettings {
  return {
    proxyUrl: normalizeProxyUrl(typeof stored?.proxyUrl === "string" ? stored.proxyUrl : undefined),
    noProxy: normalizeNoProxy(typeof stored?.noProxy === "string" ? stored.noProxy : undefined),
    proxyCredentialsSecretId: proxySecretIdSetting(stored?.proxyCredentialsSecretId, NETWORK_PROXY_CREDENTIALS_SECRET_ID),
    proxyCredentials: "",
  };
}

function healSearchProvider(stored: WebSearchProvider | undefined): WebSearchProvider {
  return stored && WEB_SEARCH_PROVIDERS.includes(stored) ? stored : DEFAULT_SETTINGS.web.searchProvider;
}

function healPluginSettings(stored: Partial<PluginSettings> | null | undefined): PluginSettings {
  const enabled: Record<string, boolean> = {};
  if (stored?.enabled && typeof stored.enabled === "object" && !Array.isArray(stored.enabled)) {
    for (const [name, value] of Object.entries(stored.enabled)) {
      enabled[name] = value === true;
    }
  }
  const sources: Record<string, string> = {};
  if (stored?.sources && typeof stored.sources === "object" && !Array.isArray(stored.sources)) {
    for (const [name, value] of Object.entries(stored.sources)) {
      if (typeof value === "string" && value.trim()) sources[name] = value.trim();
    }
  }
  const mcpState = healPluginMcpState(
    (stored as Record<string, unknown>)?.mcpState as Record<string, unknown> | null | undefined,
  );
  return {
    folder: healPluginsFolder(stored?.folder),
    enabled,
    sources,
    mcpState,
  };
}

function healPluginsFolder(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_PLUGINS_FOLDER;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_PLUGINS_FOLDER;
  // Reject absolute, traversal, or colon (Windows drive / URL) to keep deletes confined.
  if (trimmed.startsWith("/") || trimmed.includes(":") || trimmed.includes("\\")) {
    return DEFAULT_PLUGINS_FOLDER;
  }
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === ".." || segment === ".")) {
    return DEFAULT_PLUGINS_FOLDER;
  }
  // Allow dot-folders like .agentic-plugins, but require at least one non-dot segment char
  if (segments.some((segment) => segment.length === 0)) return DEFAULT_PLUGINS_FOLDER;
  return trimmed;
}

function healProvider(stored: ProviderId | undefined): ProviderId {
  return healProviderId(stored, DEFAULT_SETTINGS.provider);
}

/** The model id used for the active provider. */
export function activeModelId(settings: AgenticChatSettings): string {
  if (settings.provider === "ollama") return settings.ollamaModel;
  if (settings.provider === "openai-compatible") return settings.openaiCompatibleModel;
  return settings.openrouterModel;
}

/** Resolve the active provider/model into a buildable model config. */
export function activeModelConfig(settings: AgenticChatSettings): ModelConfig {
  return {
    provider: settings.provider,
    modelId: activeModelId(settings),
    privacy: settings.privacy,
    ollamaBaseUrl: settings.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL,
    openaiCompatibleBaseUrl: settings.openaiCompatibleBaseUrl || DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
    openaiCompatibleApiFormat: healApiFormat(settings.openaiCompatibleApiFormat),
    openaiCompatibleContextWindow: settings.openaiCompatibleContextWindow,
  };
}

/** API key for a provider. Ollama needs no real key but the OpenAI SDK wants a non-empty string. */
export function apiKeyForProvider(settings: AgenticChatSettings, provider: string): string | undefined {
  if (provider === "ollama") return "ollama";
  if (provider === "openai-compatible") return settings.openaiCompatibleApiKey.trim() || undefined;
  return settings.openrouterApiKey.trim() || undefined;
}

// Re-exported for the settings UI and tests; defined next to ProviderId in llm/models.
export { PROVIDERS } from "./llm/models";

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  openrouter: "OpenRouter",
  ollama: "Ollama (local)",
  "openai-compatible": "OpenAI-compatible",
};
