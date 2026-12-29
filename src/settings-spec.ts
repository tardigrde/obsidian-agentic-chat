// The one settings schema (#595): every stored field, its default, how a load
// heals it, how a settings-tab write is checked, and whether a change redraws
// the tab. Pure: no Obsidian import. The engine that reads this table is
// settings-engine.ts; the TypeScript shape stays in settings-schema.ts, and
// `satisfies SpecOf<AgenticChatSettings>` below keeps the two in step.

import { DEFAULT_PLUGINS_FOLDER, THINKING_CHOICE_ORDER } from "./constants";
import { healPerMcpToolMap, healPerToolMap } from "./agent/approval";
import { emptySpendLedger, healSpendLedger } from "./agent/spend-ledger";
import { DEFAULT_OLLAMA_BASE_URL, DEFAULT_OPENAI_COMPATIBLE_BASE_URL, OPENAI_COMPATIBLE_API_FORMATS, PROVIDERS } from "./llm/models";
import { healMcpServerStateMap } from "./mcp/settings";import {
  DEFAULT_PROXY_SETTINGS,
  MCP_PROXY_CREDENTIALS_SECRET_ID,
  NETWORK_PROXY_CREDENTIALS_SECRET_ID,
  OBSERVABILITY_PROXY_CREDENTIALS_SECRET_ID,
  normalizeNoProxy,
  normalizeProxyUrl,
} from "./network/proxy";
import {
  OBSERVABILITY_AUTH_HEADER_VALUE_SECRET_ID,
  OBSERVABILITY_BACKENDS,
  OBSERVABILITY_LANGFUSE_PUBLIC_KEY_SECRET_ID,
  OBSERVABILITY_LANGFUSE_SECRET_KEY_SECRET_ID,
  OBSERVABILITY_PAYLOAD_MODES,
  normalizeObservabilityEndpoint,
} from "./observability/settings";
import {
  OBSERVABILITY_ENDPOINT_CREDENTIALS_SECRET_ID,
  OLLAMA_BASE_URL_CREDENTIALS_SECRET_ID,
  OPENAI_COMPATIBLE_API_KEY_SECRET_ID,
  OPENAI_COMPATIBLE_BASE_URL_CREDENTIALS_SECRET_ID,
  OPENROUTER_API_KEY_SECRET_ID,
  WEB_SEARCH_API_KEY_SECRET_ID,
  WEB_SEARXNG_URL_CREDENTIALS_SECRET_ID,
} from "./secrets/secret-ids";
import {
  type Validation,
  validateAllowedHosts,
  validateHttpEndpoint,
  validateIgnoreRules,
  validateNoProxy,
  validateHttpHeaderName,
  validatePluginsFolder,
  validateProxyUrl,
  validateRequiredHttpUrl,
} from "./settings-validation";
import { normalizeAllowedHosts } from "./tools/web-allowlist";
import { WEB_SEARCH_PROVIDERS } from "./tools/web-search";
import { deprecated } from "./deprecations";
import { healExperiments } from "./experiments";
import { healProfiles } from "./profiles";

/** The data.json format this build reads and writes. */
export const CURRENT_SETTINGS_VERSION = 1;

/** Upper bound for the cost fields: far above any real budget, so a typo like 1e21 is caught. */
export const MAX_COST_USD = 1_000_000;
/** Far above any real model window (the largest today is about 10M), so a typo is caught. */
export const MAX_CONTEXT_WINDOW_TOKENS = 100_000_000;

/** What a check may need from the running app (the vault config folder). */
export interface FieldContext {
  configDir?: string;
}

interface FieldMeta {
  /** A change shows or hides other rows: the settings tab redraws after the write. */
  redraw?: true;
  /** The field is a user setting with a documented default (docs/reference/settings.md). */
  doc?: true;
}

export interface BoolField extends FieldMeta {
  kind: "bool";
  default: boolean;
}

export interface EnumField extends FieldMeta {
  kind: "enum";
  values: readonly string[];
  default: string;
  /** A 1.x on-load step that reads the raw stored object first. */
  fromStored?: (raw: unknown, stored: Readonly<Record<string, unknown>>) => unknown;
}

export interface NumberField extends FieldMeta {
  kind: "number";
  min: number;
  max: number;
  /** Whole numbers: a fraction is rounded on load and on write. */
  integer?: true;
  default: number;
  /** What a stored value of the wrong type loads as, when the default would widen what leaves the vault. */
  corrupt?: number;
}

export interface TextField extends FieldMeta {
  kind: "text";
  default: string;
  /** The settings-tab check. A refused write keeps the stored value. */
  validate?: (raw: string, context: FieldContext) => Validation;
  /**
   * What a load does with a stored value that `validate` refuses. Unset: the
   * load does not check it (only `normalize` runs). `keep`: the value stays and
   * the load reports it; used where the default would widen access.
   */
  onInvalid?: "default" | "keep";
  /** The canonical form a load stores (default: trimmed). Its output must pass `validate`. */
  normalize?: (raw: string) => string;
  /** An empty value means "use the default" (a base URL). */
  emptyMeansDefault?: true;
  /** The name a load report shows. Required with `onInvalid: "keep"`. */
  label?: string;
}

/** The id of a secret in Obsidian secret storage. Blank heals to the scope default. */
export interface SecretIdField {
  kind: "secretId";
  default: string;
}

/** A runtime-only secret value: never read from or written to data.json. */
export interface SecretField {
  kind: "secret";
  /** The sibling key that holds this secret's id. */
  idKey: string;
}

/** A keyed collection with its own healer, owned by its module. */
export interface MapField extends FieldMeta {
  kind: "map";
  heal: (raw: unknown) => unknown;
  default: () => unknown;
}

/** A value the build owns; a stored value is ignored. */
export interface FixedField {
  kind: "fixed";
  value: unknown;
}

export type FieldSpec = BoolField | EnumField | NumberField | TextField | SecretIdField | SecretField | MapField | FixedField;

export type SettingsGroupSpec = { readonly [key: string]: FieldSpec | SettingsGroupSpec };

/** A spec for T: every key of T. Nested objects may be groups or one field. */
export type SpecOf<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends object
    ? NonNullable<T[K]> extends unknown[]
      ? FieldSpec
      : FieldSpec | SpecOf<NonNullable<T[K]>>
    : FieldSpec;
};

/** A spec with no key that T lacks, at any depth. */
export type NoExtraKeys<S, T> = {
  [K in keyof S]: K extends keyof T
    ? S[K] extends FieldSpec
      ? S[K]
      : NoExtraKeys<S[K], NonNullable<T[K]>>
    : never;
};

const FIELD_KINDS: ReadonlySet<string> = new Set(["bool", "enum", "number", "text", "secretId", "secret", "map", "fixed"]);

/** True for a field, false for a group of fields. */
export function isFieldSpec(node: FieldSpec | SettingsGroupSpec): node is FieldSpec {
  return typeof node.kind === "string" && FIELD_KINDS.has(node.kind);
}

/** A plugins folder without the trailing slash the folder picker or a user may add. */
const pluginsFolder = (raw: string): string => raw.trim().replace(/\/+$/, "");

function proxyFields(secretIdDefault: string) {
  return {
    proxyUrl: { kind: "text", default: DEFAULT_PROXY_SETTINGS.proxyUrl, validate: validateProxyUrl, onInvalid: "default", normalize: normalizeProxyUrl, redraw: true },
    noProxy: { kind: "text", default: DEFAULT_PROXY_SETTINGS.noProxy, validate: validateNoProxy, normalize: (raw: string) => normalizeNoProxy(raw) },
    proxyCredentialsSecretId: { kind: "secretId", default: secretIdDefault },
    proxyCredentials: { kind: "secret", idKey: "proxyCredentialsSecretId" },
  } as const;
}

/**
 * Before 1.2 an OpenAI-compatible or Ollama model offered only `off`, which
 * sent nothing. Reading it as `off` now would turn reasoning off for them.
 */
function thinkingLevelFromStored(raw: unknown, stored: Readonly<Record<string, unknown>>): unknown {
  if (raw === "off" && stored.thinkingDefaultMigrated !== true && (stored.provider === "openai-compatible" || stored.provider === "ollama")) {
    deprecated("settings-thinking-off-default");
    return "default";
  }
  return raw;
}

export const SETTINGS_SPEC = {
  settingsVersion: { kind: "fixed", value: CURRENT_SETTINGS_VERSION },
  provider: { kind: "enum", values: PROVIDERS, default: "openrouter", redraw: true, doc: true },
  openrouterApiKeySecretId: { kind: "secretId", default: OPENROUTER_API_KEY_SECRET_ID },
  openrouterApiKey: { kind: "secret", idKey: "openrouterApiKeySecretId" },
  openrouterModel: { kind: "text", default: "deepseek/deepseek-v4.1-flash", doc: true },
  ollamaBaseUrl: {
    kind: "text",
    default: DEFAULT_OLLAMA_BASE_URL,
    validate: validateRequiredHttpUrl,
    onInvalid: "keep",
    emptyMeansDefault: true,
    label: "Ollama server URL",
    doc: true,
  },
  ollamaBaseUrlCredentialsSecretId: { kind: "secretId", default: OLLAMA_BASE_URL_CREDENTIALS_SECRET_ID },
  ollamaBaseUrlCredentials: { kind: "secret", idKey: "ollamaBaseUrlCredentialsSecretId" },
  ollamaModel: { kind: "text", default: "llama3.1", doc: true },
  openaiCompatibleBaseUrl: {
    kind: "text",
    default: DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
    validate: validateRequiredHttpUrl,
    onInvalid: "keep",
    emptyMeansDefault: true,
    label: "OpenAI-compatible base URL",
    doc: true,
  },
  openaiCompatibleBaseUrlCredentialsSecretId: { kind: "secretId", default: OPENAI_COMPATIBLE_BASE_URL_CREDENTIALS_SECRET_ID },
  openaiCompatibleBaseUrlCredentials: { kind: "secret", idKey: "openaiCompatibleBaseUrlCredentialsSecretId" },
  openaiCompatibleApiFormat: { kind: "enum", values: OPENAI_COMPATIBLE_API_FORMATS, default: "chat-completions", doc: true },
  openaiCompatibleApiKeySecretId: { kind: "secretId", default: OPENAI_COMPATIBLE_API_KEY_SECRET_ID },
  openaiCompatibleApiKey: { kind: "secret", idKey: "openaiCompatibleApiKeySecretId" },
  openaiCompatibleModel: { kind: "text", default: "", doc: true },
  openaiCompatibleContextWindow: { kind: "number", min: 0, max: MAX_CONTEXT_WINDOW_TOKENS, integer: true, default: 0, doc: true },
  thinkingLevel: { kind: "enum", values: THINKING_CHOICE_ORDER, default: "default", fromStored: thinkingLevelFromStored },
  thinkingDefaultMigrated: { kind: "fixed", value: true },
  profiles: { kind: "map", heal: healProfiles, default: () => ({}) },
  defaultProfile: { kind: "text", default: "" },
  // Strongest privacy out of the box: zero data retention, no prompt
  // logging/training, and any fallback provider must also satisfy both.
  privacy: {
    denyDataCollection: { kind: "bool", default: true, doc: true },
    requireZDR: { kind: "bool", default: true, doc: true },
    allowFallbacks: { kind: "bool", default: true, doc: true },
  },
  approval: {
    perTool: { kind: "map", heal: healPerToolMap, default: () => ({}) },
    perMcpTool: { kind: "map", heal: healPerMcpToolMap, default: () => ({}) },
    confirmYolo: { kind: "bool", default: true },
  },
  plugins: {
    folder: { kind: "text", default: DEFAULT_PLUGINS_FOLDER, validate: validatePluginsFolder, onInvalid: "default", normalize: pluginsFolder, redraw: true },
    enabled: { kind: "map", heal: healPluginEnabled, default: () => ({}) },
    sources: { kind: "map", heal: healPluginSources, default: () => ({}) },
    mcpState: { kind: "map", heal: (raw) => healMcpServerStateMap(isPlainRecord(raw) ? raw : null), default: () => ({}) },
  },
  ignoredGlobs: {
    kind: "text",
    default: "",
    validate: (raw, context) => validateIgnoreRules(raw, context.configDir),
    onInvalid: "keep",
    label: "Ignored paths",
  },
  notifications: {
    enabled: { kind: "bool", default: true },
    costAlertUsd: { kind: "number", min: 0, max: MAX_COST_USD, default: 0, doc: true },
    costCapUsd: { kind: "number", min: 0, max: MAX_COST_USD, default: 0, doc: true },
    totalCapUsd: { kind: "number", min: 0, max: MAX_COST_USD, default: 0, doc: true },
  },
  spendLedger: { kind: "map", heal: healSpendLedger, default: emptySpendLedger },
  compaction: {
    enabled: { kind: "bool", default: true, doc: true },
  },
  network: {
    ...proxyFields(NETWORK_PROXY_CREDENTIALS_SECRET_ID),
    // The global proxy is the documented one; the MCP and observability overrides default to it.
    proxyUrl: { ...proxyFields(NETWORK_PROXY_CREDENTIALS_SECRET_ID).proxyUrl, doc: true },
    noProxy: { ...proxyFields(NETWORK_PROXY_CREDENTIALS_SECRET_ID).noProxy, doc: true },
  },
  web: {
    enabled: { kind: "bool", default: false, redraw: true, doc: true },
    searchProvider: { kind: "enum", values: WEB_SEARCH_PROVIDERS, default: "tavily", redraw: true, doc: true },
    searchApiKeySecretId: { kind: "secretId", default: WEB_SEARCH_API_KEY_SECRET_ID },
    searchApiKey: { kind: "secret", idKey: "searchApiKeySecretId" },
    searxngUrl: { kind: "text", default: "", validate: validateHttpEndpoint, onInvalid: "keep", label: "SearXNG instance URL" },
    searxngUrlCredentialsSecretId: { kind: "secretId", default: WEB_SEARXNG_URL_CREDENTIALS_SECRET_ID },
    searxngUrlCredentials: { kind: "secret", idKey: "searxngUrlCredentialsSecretId" },
    allowedHosts: {
      kind: "text",
      default: "",
      validate: validateAllowedHosts,
      // A list the load cannot read stays, so web fetch matches none of it:
      // the default (empty) would allow every public host.
      onInvalid: "keep",
      normalize: normalizeAllowedHosts,
      label: "Allowed hosts",
      doc: true,
    },
  },
  mcp: {
    enabled: { kind: "bool", default: false, redraw: true, doc: true },
    ...proxyFields(MCP_PROXY_CREDENTIALS_SECRET_ID),
  },
  observability: {
    enabled: { kind: "bool", default: false, redraw: true, doc: true },
    backend: { kind: "enum", values: OBSERVABILITY_BACKENDS, default: "langfuse", redraw: true },
    endpoint: { kind: "text", default: "", validate: validateHttpEndpoint, onInvalid: "default", normalize: normalizeObservabilityEndpoint },
    endpointCredentialsSecretId: { kind: "secretId", default: OBSERVABILITY_ENDPOINT_CREDENTIALS_SECRET_ID },
    endpointCredentials: { kind: "secret", idKey: "endpointCredentialsSecretId" },
    ...proxyFields(OBSERVABILITY_PROXY_CREDENTIALS_SECRET_ID),
    // A corrupt rate exports nothing: the default (every turn) would send more off-device.
    sampleRate: { kind: "number", min: 0, max: 100, integer: true, default: 100, corrupt: 0, doc: true },
    payloadMode: { kind: "enum", values: OBSERVABILITY_PAYLOAD_MODES, default: "metadata" },
    langfusePublicKeySecretId: { kind: "secretId", default: OBSERVABILITY_LANGFUSE_PUBLIC_KEY_SECRET_ID },
    langfusePublicKey: { kind: "secret", idKey: "langfusePublicKeySecretId" },
    langfuseSecretKeySecretId: { kind: "secretId", default: OBSERVABILITY_LANGFUSE_SECRET_KEY_SECRET_ID },
    langfuseSecretKey: { kind: "secret", idKey: "langfuseSecretKeySecretId" },
    authHeaderName: { kind: "text", default: "", validate: validateHttpHeaderName, onInvalid: "keep", label: "Auth header name" },
    authHeaderValueSecretId: { kind: "secretId", default: OBSERVABILITY_AUTH_HEADER_VALUE_SECRET_ID },
    authHeaderValue: { kind: "secret", idKey: "authHeaderValueSecretId" },
  },
  experiments: { kind: "map", heal: healExperiments, default: () => ({}) },
} as const satisfies SettingsGroupSpec;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Per-plugin enable toggles keyed by manifest name: only `true` enables. */
function healPluginEnabled(raw: unknown): Record<string, boolean> {
  const enabled: Record<string, boolean> = {};
  if (isPlainRecord(raw)) for (const [name, value] of Object.entries(raw)) enabled[name] = value === true;
  return enabled;
}

/** Provenance labels per plugin name; blank labels are dropped. */
function healPluginSources(raw: unknown): Record<string, string> {
  const sources: Record<string, string> = {};
  if (isPlainRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) if (typeof value === "string" && value.trim()) sources[name] = value.trim();
  }
  return sources;
}
