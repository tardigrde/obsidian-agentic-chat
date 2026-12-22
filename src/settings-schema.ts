import { isPrivateNetworkUrl } from "./utils/host-policy";
import { deprecated } from "./deprecations";
import { NO_API_KEY_PLACEHOLDER, THINKING_CHOICE_ORDER, type ThinkingChoice } from "./constants";
import {
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  type ModelConfig,
  type OpenAICompatibleApiFormat,
  type PrivacySettings,
  type ProviderId,
} from "./llm/models";
import { APPROVAL_POLICIES, type ApprovalPolicy, type ApprovalSettings } from "./agent/approval";
import { MUTATING_TOOLS } from "./tools/tool-contracts";
import { isShippedSystemPrompt } from "./agent/past-default-prompts";
import { DEFAULT_SYSTEM_PROMPT } from "./agent/system-prompt";
import { isRecord } from "./utils/records";
import { noticeSafeUrl } from "./utils/url";
import type { PluginSettings } from "./plugins/settings";
import type { StoredProfiles } from "./profiles";
import type { McpSettings } from "./mcp/settings";
import type { WebSearchProvider } from "./tools/web-search";
import type { StoredProxySettings } from "./network/proxy";
import type { SpendLedger } from "./agent/spend-ledger";
import type { ObservabilitySettings } from "./observability/settings";
import { CURRENT_SETTINGS_VERSION, type FieldSpec, type NoExtraKeys, SETTINGS_SPEC, type SpecOf } from "./settings-spec";
import { defaultsFrom, fieldAt, healGroup, preserveUnknownSettingValues, storedValueProblems } from "./settings-engine";

export { CURRENT_SETTINGS_VERSION, noticeSafeUrl };

export const THINKING_LEVELS: ThinkingChoice[] = THINKING_CHOICE_ORDER;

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
  constructor(readonly version: number | string) {
    const shown =
      typeof version === "number" && Number.isFinite(version)
        ? String(version)
        : typeof version === "string"
          ? version
          : "an unrecognized value";
    super(
      `Your Agentic Chat settings use format ${shown} from a newer version of Agentic Chat, but this build supports ${CURRENT_SETTINGS_VERSION}. ` +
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
  /** Secret id for `user:pass@` typed into the Ollama URL. */
  ollamaBaseUrlCredentialsSecretId: string;
  /** Runtime-only credentials moved out of the Ollama URL. */
  ollamaBaseUrlCredentials: string;
  ollamaModel: string;
  openaiCompatibleBaseUrl: string;
  /** Secret id for `user:pass@` typed into the gateway URL. */
  openaiCompatibleBaseUrlCredentialsSecretId: string;
  /** Runtime-only credentials moved out of the gateway URL. */
  openaiCompatibleBaseUrlCredentials: string;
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
  /**
   * Model profiles besides the three starting ones, by id (#673). The flat keys
   * above stay the starting profiles, so an older build keeps working on them.
   * Read and edit through profile-settings.ts.
   */
  profiles: StoredProfiles;
  /** The profile new chats use, when it is not a starting one. Empty: the starting profile of `provider`. */
  defaultProfile: string;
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
  /** Experimental features by id (`src/experiments.ts`); unknown ids are kept. */
  experiments: Record<string, boolean>;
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
  /** Secret id for `user:pass@` typed into the SearXNG URL. */
  searxngUrlCredentialsSecretId: string;
  /** Runtime-only credentials moved out of the SearXNG URL. */
  searxngUrlCredentials: string;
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

// The schema and the settings type agree at compile time: every key of the
// type has a spec entry, and the spec has no key the type lacks.
void (SETTINGS_SPEC satisfies SpecOf<AgenticChatSettings> & NoExtraKeys<typeof SETTINGS_SPEC, AgenticChatSettings>);

/** The defaults every load starts from: built from the settings schema (settings-spec.ts). */
export const DEFAULT_SETTINGS: AgenticChatSettings = defaultsFrom(SETTINGS_SPEC) as unknown as AgenticChatSettings;

/** The schema field behind a dotted settings key (a settings-tab control key), if any. */
export function settingsField(key: string): FieldSpec | undefined {
  return fieldAt(SETTINGS_SPEC, key);
}

/** Version of a stored data.json; pre-versioning files are format 1. */
export function settingsVersionOf(stored: unknown): number {
  if (!isRecord(stored)) return 1;
  if (!Object.prototype.hasOwnProperty.call(stored, "settingsVersion")) return 1;
  const version = stored.settingsVersion;
  if (typeof version !== "number" || !Number.isFinite(version)) {
    // A present but unreadable version is not legacy format 1: refuse it like
    // a future version, so the load never rewrites the file.
    throw new SettingsVersionError(typeof version === "string" ? version : Number.NaN);
  }
  return Math.trunc(version);
}

type SettingsMigration = (stored: Record<string, unknown>) => Record<string, unknown>;

/**
 * Older data.json formats migrate here, one step per version. Empty today:
 * version 1 is the first stamped format.
 */
const SETTINGS_MIGRATIONS: Readonly<Record<number, SettingsMigration>> = {};

/**
 * Load a stored data.json: migrate older formats, drop retired keys, then heal
 * every field by the settings schema (settings-spec.ts). Keys this build does
 * not know are kept.
 */
export function mergeSettings(stored: Partial<AgenticChatSettings> | null | undefined): AgenticChatSettings {
  const version = settingsVersionOf(stored);
  if (version > CURRENT_SETTINGS_VERSION) throw new SettingsVersionError(version);
  const remaining = dropRetiredSettingKeys(migrateSettings(stored, version));
  const healed = healGroup(SETTINGS_SPEC, remaining, remaining) as unknown as AgenticChatSettings;
  preserveUnknownSettingValues(SETTINGS_SPEC, remaining, healed);
  return healed;
}

/**
 * Stored values the load kept although the settings tab would refuse them,
 * because the default would widen access (an allowlist, ignored paths) or
 * silently change a gateway. One line each, for a notice after load.
 */
export function settingsLoadProblems(settings: AgenticChatSettings, configDir?: string): string[] {
  return storedValueProblems(SETTINGS_SPEC, settings, { configDir });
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

/** A data.json key of a removed feature: dropped on load, with an optional one-time notice. */
interface RetiredSetting {
  readonly path: string;
  /** Records the legacy path for /doctor (src/deprecations.ts). */
  readonly deprecate?: () => void;
  /** User-facing notices for the stored value; called only when the key is present. */
  readonly notice?: (value: unknown) => string[];
  /** Carries the stored value into current keys of `root` (a copy) before the key is dropped. */
  readonly migrate?: (value: unknown, root: Record<string, unknown>) => void;
}

const retiredKey = (): void => deprecated("settings-retired-keys");

/** Retired persisted mode values (the `mode` key is dropped on load), with the name the user knew them by. */
const RETIRED_MODE_LABELS: Readonly<Record<string, string>> = { plan: "Plan", ask: "Ask", agent: "Agent" };

/**
 * Every retired data.json key, in notice order. The one list for the drop on
 * load and the upgrade notices.
 */
const RETIRED_SETTINGS: readonly RetiredSetting[] = [
  {
    // The global "Before mutating tools" policy (ADR 0017). Its deny becomes rows; its allow asks.
    path: "approval.mutating",
    deprecate: () => deprecated("settings-approval-global-policy"),
    migrate: (value, root) => {
      if (value === "deny") denyEveryChangeByRow(root);
    },
    notice: (value) =>
      value === "allow"
        ? [
            '"Allow automatically" for vault changes was removed. Changes now ask in Safe mode. To stop the question ' +
              "for a tool, set its row to Allow in Settings → Agent → Per-tool overrides, or switch the chat to YOLO.",
          ]
        : [],
  },
  {
    path: "approval.workingDirs",
    deprecate: () => deprecated("settings-approval-working-dirs"),
    notice: (value) => {
      const dirs = Array.isArray(value)
        ? value.filter((dir): dir is string => typeof dir === "string" && dir.trim() !== "")
        : [];
      const yours = dirs.length > 0 ? ` Your working directories were: ${dirs.join(", ")}.` : "";
      return [
        `Working directories were removed in this version.${yours} The agent can now read the whole vault without asking. To keep it out of a folder, add it to Settings → Agent → Ignored files.`,
      ];
    },
  },
  {
    path: "mode",
    deprecate: retiredKey,
    notice: (value) =>
      typeof value === "string" && Object.prototype.hasOwnProperty.call(RETIRED_MODE_LABELS, value)
        ? [`${RETIRED_MODE_LABELS[value]} mode was removed in this version. Agentic Chat now starts in Safe mode.`]
        : [],
  },
  {
    path: "systemPrompt",
    deprecate: retiredKey,
    notice: (value) =>
      typeof value === "string" &&
      value.trim() &&
      value.trim() !== DEFAULT_SYSTEM_PROMPT.trim() &&
      !isShippedSystemPrompt(value)
        ? [
            "The custom System prompt setting was removed in this version. It was not copied automatically: " +
              "put the prompt you want in AGENTS.md at the vault root.",
          ]
        : [],
  },
  {
    path: "outputStyle",
    deprecate: retiredKey,
    notice: (value) =>
      typeof value === "string" && value !== "default"
        ? [`Output styles were removed in this version. Your "${value}" style no longer applies. Put the style you want in AGENTS.md or in your message.`]
        : [],
  },
  {
    path: "embeddings",
    deprecate: retiredKey,
    notice: (value) =>
      isRecord(value) && value.enabled === true
        ? ["The semantic index was removed in this version. No tool read it. The agent uses vault search."]
        : [],
  },
  {
    path: "mcp.servers",
    deprecate: retiredKey,
    notice: (value) => {
      if (!Array.isArray(value)) return [];
      const notices: string[] = [];
      for (const server of value) {
        if (!isRecord(server) || server.source === "plugin") continue;
        const name = typeof server.name === "string" && server.name.trim() ? server.name.trim() : "Unnamed server";
        const url = typeof server.url === "string" && server.url.trim() ? noticeSafeUrl(server.url.trim()) : "(no URL)";
        notices.push(
          `The MCP server "${name}" (${url}) was not carried over: server endpoints now live in plugin packages. ` +
            "Add it again in Settings → Advanced → MCP.",
        );
      }
      return notices;
    },
  },
  ...[
    "projects",
    "agentsFolder",
    "enableBuiltinAgents",
    "toolBudget",
    "maxTurnsPerPrompt",
    "subagentTimeoutSeconds",
    "temperature",
    "maxTokens",
    "requestTimeoutMs",
    "maxNetworkRetries",
    "maxParallelSubagents",
    "compaction.thresholdPercent",
    "web.maxResults",
    "web.fetchCharLimit",
  ].map((path): RetiredSetting => ({ path, deprecate: retiredKey })),
];

/**
 * What a stored global Deny refused, as rows: a Deny on every built-in change
 * tool without its own row, and on every MCP server. A per-tool row won over the
 * global Deny and a server row did not, so every call gets the same answer.
 */
function denyEveryChangeByRow(root: Record<string, unknown>): void {
  const approval = root.approval;
  if (!isRecord(approval)) return;
  const perTool = isRecord(approval.perTool) ? approval.perTool : (approval.perTool = {});
  for (const tool of MUTATING_TOOLS) {
    if (!APPROVAL_POLICIES.includes(perTool[tool] as ApprovalPolicy)) perTool[tool] = "deny";
  }
  const plugins = root.plugins;
  const servers = isRecord(plugins) && isRecord(plugins.mcpState) ? Object.values(plugins.mcpState) : [];
  for (const server of servers) if (isRecord(server)) server.approval = "deny";
}

/** The parent object of a dotted path and the leaf key, or undefined when a part is missing. */
function settingParent(target: unknown, path: string): { parent: Record<string, unknown>; leaf: string } | undefined {
  const parts = path.split(".");
  let parent = target;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(parent)) return undefined;
    parent = parent[part];
  }
  const leaf = parts[parts.length - 1];
  return isRecord(parent) && Object.prototype.hasOwnProperty.call(parent, leaf) ? { parent, leaf } : undefined;
}

/**
 * Drop retired feature keys from a copy of the persisted object, so a legacy
 * key from an older data.json is neither carried nor re-saved.
 */
function dropRetiredSettingKeys(stored: Record<string, unknown> | null | undefined): Record<string, unknown> {
  // A data.json that is not an object (a string, a number) heals to defaults.
  const remaining = structuredClone(isRecord(stored) ? stored : {});
  const dropped: RetiredSetting[] = [];
  for (const retired of RETIRED_SETTINGS) {
    const found = settingParent(remaining, retired.path);
    if (!found) continue;
    retired.migrate?.(found.parent[found.leaf], remaining);
    delete found.parent[found.leaf];
    dropped.push(retired);
  }
  if (dropped.length === 0) return remaining;
  for (const retired of dropped) retired.deprecate?.();
  // Make the silent drop of hand-authored config visible (until the next save).
  console.warn(`Agentic chat: dropped retired setting(s): ${dropped.map((retired) => retired.path).join(", ")}.`);
  return remaining;
}

/**
 * User-facing notices for retired settings that THIS stored data.json still carries
 * and that `mergeSettings` is about to drop. Pure: call it on the raw stored
 * object before the healed settings are saved. Because the healed shape no
 * longer holds these keys, a second load returns nothing.
 */
export function retiredSettingsNotices(stored: unknown): string[] {
  if (!isRecord(stored)) return [];
  return RETIRED_SETTINGS.flatMap((retired) => {
    const found = retired.notice ? settingParent(stored, retired.path) : undefined;
    return found && retired.notice ? retired.notice(found.parent[found.leaf]) : [];
  });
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
    ollamaBaseUrlCredentials: settings.ollamaBaseUrlCredentials,
    openaiCompatibleBaseUrl: settings.openaiCompatibleBaseUrl || DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
    openaiCompatibleBaseUrlCredentials: settings.openaiCompatibleBaseUrlCredentials,
    openaiCompatibleApiFormat: settings.openaiCompatibleApiFormat,
    openaiCompatibleContextWindow: settings.openaiCompatibleContextWindow,
  };
}

/**
 * API key for a provider. Ollama and a self-hosted OpenAI-compatible server on the local
 * network (A10-M23) need no key, but the OpenAI SDK wants a non-empty string. A hosted
 * gateway with an empty key stays blocked: "No API key" is the clearer error.
 */
export function apiKeyForProvider(settings: AgenticChatSettings, provider: string): string | undefined {
  if (provider === "ollama") return "ollama";
  if (provider === "openai-compatible") {
    const key = settings.openaiCompatibleApiKey.trim();
    if (key) return key;
    return isPrivateNetworkUrl(settings.openaiCompatibleBaseUrl) ? NO_API_KEY_PLACEHOLDER : undefined;
  }
  return settings.openrouterApiKey.trim() || undefined;
}

// Re-exported for the settings UI and tests; defined next to ProviderId in llm/models.
export { PROVIDERS } from "./llm/models";
export { NO_API_KEY_PLACEHOLDER };

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  openrouter: "OpenRouter",
  ollama: "Ollama (local)",
  "openai-compatible": "OpenAI-compatible",
};
