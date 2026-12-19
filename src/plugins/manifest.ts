/**
 * Hand-rolled closed-schema validation for Agent Plugins 1.0.0 manifests.
 *
 * Implements the plugin.json (§5) and mcp.json (§7.2) rules from the
 * agent-plugins.org specification. The canonical JSON Schemas are vendored
 * under `schemas/` for reference and conformance tests; validation here is
 * deliberately dependency-free (no ajv, mobile-safe) and produces precise
 * per-rule reports so the settings UI and `/doctor` can surface failures.
 *
 * Failure semantics (per spec):
 * - plugin.json: unknown top-level fields, non-object `extensions`, and any
 *   `author` shape this client does not understand are reported + ignored
 *   (non-fatal). Any other schema violation is fatal: the whole plugin is
 *   rejected and nothing in it is loaded.
 * - mcp.json: invalid/mismatched top-level disables MCP for that plugin only.
 *   An invalid server entry disables that entry only. Entries whose declared
 *   transport the client does not support are skipped (not errors).
 */
import { assertValidHttpHeaderName, assertValidHttpHeaderValue } from "../mcp/http-headers";
import { mcpUrlProblem } from "../utils/host-policy";
import { errorMessage } from "../utils/errors";
import { isRecord } from "../utils/records";

/** Canonical plugin manifest schema identifier for Agent Plugins 1.0.0. */
export const AGENT_PLUGINS_SCHEMA_ID = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
/** Canonical MCP configuration schema identifier for Agent Plugins 1.0.0. */
export const AGENT_PLUGINS_MCP_SCHEMA_ID = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";

/** Vault-scoped user collection package: ships empty, holds the user's own custom skills. */
export const USER_SKILLS_PACKAGE = "my-skills";

/** First-party package names: created by the plugin or the user, trusted content, never silently replaced by installs. */
export const FIRST_PARTY_PACKAGE_NAMES: ReadonlySet<string> = new Set(["builtins", "legacy-skills", USER_SKILLS_PACKAGE]);
/** The Agent Plugins spec version this client implements. */
export const AGENT_PLUGINS_VERSION = "1.0.0";

const SCHEMA_ID_PATTERN = /^https:\/\/(?:api\.)?agent-plugins\.org\/schemas\/(\d+)\.(\d+)\.(\d+)\/(plugin|mcp)\.schema\.json$/;

/**
 * The spec version an Agent Plugins `$schema` id names, or null when it is not
 * one. A later 1.x only adds fields (semver), so this client loads it: unknown
 * fields there are reported and ignored, not fatal.
 */
export function agentPluginsSchemaVersion(id: unknown, kind: "plugin" | "mcp"): [number, number, number] | null {
  if (typeof id !== "string") return null;
  const match = SCHEMA_ID_PATTERN.exec(id);
  if (!match || match[4] !== kind) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Same major as this client: loadable. */
function isSupportedSchema(id: unknown, kind: "plugin" | "mcp"): boolean {
  return agentPluginsSchemaVersion(id, kind)?.[0] === AGENT_PLUGINS_MAJOR;
}

/** A 1.x newer than 1.0.0: its unknown fields are expected, not typos. */
function isNewerMinorSchema(id: unknown, kind: "plugin" | "mcp"): boolean {
  const version = agentPluginsSchemaVersion(id, kind);
  return version !== null && version[0] === AGENT_PLUGINS_MAJOR && (version[1] > 0 || version[2] > 0);
}

const AGENT_PLUGINS_MAJOR = 1;

/** Transports this client can actually connect to. Others are skipped + reported. */
export const SUPPORTED_MCP_TRANSPORTS = ["streamable-http"] as const;

export type McpTransport = "stdio" | "streamable-http" | "sse";

/** A single audit line for a manifest/plugin/component. */
export interface PluginReportItem {
  severity: "error" | "warning" | "info";
  message: string;
}

export interface PluginManifestAuthor {
  name?: string;
  email?: string;
  url?: string;
}

/** The portable fields of a valid plugin.json. */
export interface PluginManifest {
  name: string;
  version?: string;
  description?: string;
  author?: PluginManifestAuthor;
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  /** Client extension namespaces; contents are ignored unless implemented. */
  extensions?: Record<string, unknown>;
}

export interface PluginManifestValidation {
  /** Parsed manifest when the required fields are valid; null on fatal violations. */
  manifest: PluginManifest | null;
  /** Fatal violation that rejects the whole plugin, or null. */
  fatal: string | null;
  reports: PluginReportItem[];
}

export interface PluginMcpServer {
  /** Server key as written in mcpServers. */
  key: string;
  transport: McpTransport;
  /** Remote transports only. */
  url?: string;
  /** Remote transports only: literal request headers (never credentials). */
  headers?: Record<string, string>;
  /** stdio only. */
  command?: string;
  /** stdio only. */
  args?: string[];
  /** stdio only. */
  env?: Record<string, string>;
  /** stdio only. */
  cwd?: string;
  /** Validation problems that make this entry invalid (entry is skipped). */
  problems: string[];
}

export interface PluginMcpValidation {
  /** True when mcp.json is valid at the top level (schema + version match). */
  ok: boolean;
  /** Fatal top-level reason; null when ok. */
  reason: string | null;
  /** Parsed server entries (valid or invalid; unsupported transports included for reporting). */
  servers: PluginMcpServer[];
  reports: PluginReportItem[];
}

const PLUGIN_TOP_LEVEL_FIELDS = new Set([
  "$schema",
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);

/**
 * Parse + validate a plugin.json document. Returns either the parsed manifest
 * (fatal === null) or the fatal violation plus any non-fatal reports.
 */
export function validatePluginManifest(raw: string): PluginManifestValidation {
  const reports: PluginReportItem[] = [];
  const value = parseJsonObject(raw);
  if (value === undefined) {
    return { manifest: null, fatal: "plugin.json is not valid JSON.", reports };
  }

  for (const key of Object.keys(value)) {
    if (!PLUGIN_TOP_LEVEL_FIELDS.has(key)) {
      reports.push({ severity: "warning", message: `Unknown top-level field "${key}" ignored.` });
    }
  }

  const schemaProblem = manifestSchemaProblem(value);
  if (schemaProblem) return { manifest: null, fatal: schemaProblem, reports };

  const nameValue = value.name;
  if (typeof nameValue !== "string" || !validatePluginName(nameValue)) {
    return {
      manifest: null,
      fatal:
        'plugin.json "name" must be 1-64 characters of a-z, 0-9, "-" and ".", ' +
        "start and end alphanumeric, with no \"--\" or \"..\".",
      reports,
    };
  }

  const fatalField = firstFatalFieldViolation(value, reports);
  if (fatalField) return { manifest: null, fatal: fatalField, reports };

  return {
    manifest: manifestFromFields(value, nameValue),
    fatal: null,
    reports,
  };
}

function manifestFromFields(value: Record<string, unknown>, nameValue: string): PluginManifest {
  const author = authorFromValue(value.author);
  return {
    name: nameValue,
    ...(typeof value.version === "string" ? { version: value.version } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(author ? { author } : {}),
    ...(typeof value.homepage === "string" ? { homepage: value.homepage } : {}),
    ...(typeof value.repository === "string" ? { repository: value.repository } : {}),
    ...(typeof value.license === "string" ? { license: value.license } : {}),
    ...(isStringArray(value.keywords) ? { keywords: value.keywords as string[] } : {}),
    ...(isRecord(value.extensions) ? { extensions: value.extensions } : {}),
  };
}

function manifestSchemaProblem(value: Record<string, unknown>): string | null {
  const schema = value["$schema"];
  if (isSupportedSchema(schema, "plugin")) return null;
  if (typeof schema !== "string") return 'plugin.json must declare a "$schema" string.';
  return (
    `plugin.json targets unsupported Agent Plugins schema "${schema}". ` +
    `This client supports ${AGENT_PLUGINS_VERSION} (${AGENT_PLUGINS_SCHEMA_ID}).`
  );
}

const FATAL_STRING_FIELDS: ReadonlyArray<{ field: string; message: string }> = [
  { field: "version", message: 'plugin.json "version" must be a string.' },
  { field: "description", message: 'plugin.json "description" must be a string.' },
  { field: "homepage", message: 'plugin.json "homepage" must be a string.' },
  { field: "repository", message: 'plugin.json "repository" must be a string.' },
  { field: "license", message: 'plugin.json "license" must be a string.' },
];

/** Returns the fatal violation message for a known top-level field, or null. */
function firstFatalFieldViolation(value: Record<string, unknown>, reports: PluginReportItem[]): string | null {
  for (const { field, message } of FATAL_STRING_FIELDS) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      reports.push({ severity: "error", message });
      return message;
    }
  }
  if (value.keywords !== undefined && !isStringArray(value.keywords)) {
    const message = 'plugin.json "keywords" must be an array of strings.';
    reports.push({ severity: "error", message });
    return message;
  }
  if (value.author !== undefined && authorFromValue(value.author) === undefined) {
    // A newer author shape is not fatal: report + ignore it, like extensions.
    reports.push({ severity: "warning", message: 'plugin.json "author" is not understood; it was ignored.' });
  }
  if (value.extensions !== undefined && !isRecord(value.extensions)) {
    // Non-object extensions is explicitly non-fatal: report + ignore.
    reports.push({
      severity: "warning",
      message: 'plugin.json "extensions" is not an object; it was ignored.',
    });
  }
  return null;
}

/**
 * Validate an mcp.json document for a plugin that already passed manifest
 * validation (version match against the plugin's declared schema is checked
 * by the caller via `validateMcpVersion`).
 */
export function validateMcpConfig(raw: string, expectedSchemaId: string): PluginMcpValidation {
  const reports: PluginReportItem[] = [];
  const value = parseJsonObject(raw);
  if (value === undefined) {
    return {
      ok: false,
      reason: "mcp.json is not valid JSON.",
      servers: [],
      reports,
    };
  }

  const schema = value["$schema"];
  const newer = isNewerMinorSchema(schema, "mcp");
  const topLevelKeys = Object.keys(value);
  const unknownTopLevel = topLevelKeys.filter((key) => key !== "$schema" && key !== "mcpServers");
  if (newer) {
    for (const key of unknownTopLevel) reports.push({ severity: "warning", message: `mcp.json field "${key}" is not known to this version; ignored.` });
  }
  if (topLevelKeys.length === 0 || (!newer && unknownTopLevel.length > 0)) {
    return {
      ok: false,
      reason: 'mcp.json must be an object containing only "$schema" and "mcpServers".',
      servers: [],
      reports,
    };
  }

  const expectedMajor = agentPluginsSchemaVersion(expectedSchemaId, "mcp")?.[0];
  if (schema !== expectedSchemaId && (!isSupportedSchema(schema, "mcp") || expectedMajor !== AGENT_PLUGINS_MAJOR)) {
    return {
      ok: false,
      reason:
        `mcp.json "$schema" (${String(schema)}) does not match the plugin manifest version ` +
        `(${expectedSchemaId}).`,
      servers: [],
      reports,
    };
  }

  const mcpServers = value.mcpServers;
  if (!isRecord(mcpServers)) {
    return {
      ok: false,
      reason: 'mcp.json "mcpServers" must be an object.',
      servers: [],
      reports,
    };
  }

  const servers: PluginMcpServer[] = [];
  for (const [key, entry] of Object.entries(mcpServers)) {
    servers.push(validateMcpServerEntry(key, entry, reports, newer));
  }
  return { ok: true, reason: null, servers, reports };
}

function validateMcpServerEntry(key: string, value: unknown, reports: PluginReportItem[], newer = false): PluginMcpServer {
  const problems: string[] = [];
  if (!isRecord(value)) {
    problems.push("server entry must be an object.");
    reports.push({ severity: "error", message: `mcp.json server "${key}" is not an object; skipped.` });
    return { key, transport: "streamable-http", problems };
  }
  const record = value;
  const transport = record.type;
  if (transport !== "stdio" && transport !== "streamable-http" && transport !== "sse") {
    problems.push(`unknown transport type "${String(transport)}".`);
    reports.push({ severity: "error", message: `mcp.json server "${key}" has ${problems[0]}` });
    return { key, transport: "streamable-http", problems };
  }

  const misplaced = misplacedFieldProblems(record, transport);
  // A newer 1.x may add server fields: warn and ignore them. In a 1.0.0 file an
  // unknown field is most likely a typo, so it stays an error (per spec).
  if (newer) for (const problem of misplaced) reports.push({ severity: "warning", message: `mcp.json server "${key}": ${problem} Ignored.` });
  else problems.push(...misplaced);
  if (transport === "stdio") {
    validateStdioEntry(key, record, problems, reports);
  } else {
    validateRemoteEntry(key, record, problems, reports);
  }
  if (problems.length > 0) {
    reports.push({ severity: "error", message: `mcp.json server "${key}" is invalid; skipped.` });
  }
  return { key, transport, ...entryRecordFields(record), problems };
}

function misplacedFieldProblems(record: Record<string, unknown>, transport: McpTransport): string[] {
  const allowed =
    transport === "stdio" ? new Set(["type", "command", "args", "env", "cwd"]) : new Set(["type", "url", "headers"]);
  const problems: string[] = [];
  for (const field of Object.keys(record)) {
    if (!allowed.has(field)) {
      problems.push(`unknown or misplaced field "${field}" for ${transport}.`);
    }
  }
  return problems;
}

function entryRecordFields(record: Record<string, unknown>): Omit<PluginMcpServer, "key" | "transport" | "problems"> {
  return {
    ...(typeof record.url === "string" ? { url: record.url } : {}),
    ...(isStringRecord(record.headers) ? { headers: record.headers as Record<string, string> } : {}),
    ...(typeof record.command === "string" ? { command: record.command } : {}),
    ...(Array.isArray(record.args) && record.args.every((arg) => typeof arg === "string")
      ? { args: record.args }
      : {}),
    ...(isStringRecord(record.env) ? { env: record.env as Record<string, string> } : {}),
    ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
  };
}

function validateStdioEntry(
  key: string,
  record: Record<string, unknown>,
  problems: string[],
  reports: PluginReportItem[],
): void {
  const command = record.command;
  if (typeof command !== "string" || !command.trim()) {
    problems.push("stdio servers require a non-empty \"command\" string.");
  } else if (!isSingleExecutableToken(command)) {
    problems.push('stdio "command" must be a single executable token (bare name or "./"-relative path).');
  }
  if (record.args !== undefined && !(Array.isArray(record.args) && record.args.every((arg) => typeof arg === "string"))) {
    problems.push('stdio "args" must be an array of strings.');
  }
  if (record.env !== undefined) {
    validateStdioEnv(key, record.env, problems);
  }
  if (record.cwd !== undefined) {
    const cwd = record.cwd;
    if (typeof cwd !== "string" || !validCwdForm(cwd)) {
      problems.push(
        'stdio "cwd" must be "./"-relative, ${PLUGIN_ROOT}-rooted, or ${PLUGIN_DATA}-rooted, within the boundary.',
      );
    }
  }
  if (!(SUPPORTED_MCP_TRANSPORTS as readonly string[]).includes("stdio")) {
    reports.push({
      severity: "info",
      message: `mcp.json server "${key}" uses stdio, which this client does not support; skipped.`,
    });
  }
}

function validateStdioEnv(key: string, envValue: unknown, problems: string[]): void {
  if (!isStringRecord(envValue)) {
    problems.push('stdio "env" must be an object of strings.');
    return;
  }
  const env = envValue as Record<string, string>;
  for (const envKey of Object.keys(env)) {
    if (envKey === "PLUGIN_ROOT" || envKey === "PLUGIN_DATA") {
      problems.push(`stdio "env" must not override the reserved variable ${envKey}.`);
    }
  }
}

function validateRemoteEntry(
  key: string,
  record: Record<string, unknown>,
  problems: string[],
  reports: PluginReportItem[],
): void {
  const url = record.url;
  if (typeof url !== "string" || !url.trim()) {
    problems.push('remote servers require a non-empty "url" string.');
  } else {
    const urlProblem = validateMcpUrl(url);
    if (urlProblem) problems.push(urlProblem);
  }
  if (record.headers !== undefined) {
    if (!isStringRecord(record.headers)) {
      problems.push('"headers" must be an object of strings.');
    } else {
      validateMcpHeaders(record.headers as Record<string, string>, problems, reports);
    }
  }
  const transport = record.type as McpTransport;
  if (!(SUPPORTED_MCP_TRANSPORTS as readonly string[]).includes(transport)) {
    reports.push({
      severity: "info",
      message: `mcp.json server "${key}" uses ${transport}, which this client does not support; skipped.`,
    });
  }
}

/** Absolute HTTP(S) URL, no user info or fragment; non-loopback hosts require HTTPS. */
export function validateMcpUrl(url: string): string | null {
  return mcpUrlProblem(url);
}

/** Headers plugins may never declare: the client owns framing, connection, and hop-by-hop headers. */
const HARD_BLOCKED_HEADERS = new Set([
  "authorization",
  "host",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "trailer",
  "te",
  "proxy-authenticate",
  "proxy-authorization",
]);

/**
 * Protocol headers the client always sets itself; a plugin declaring them is
 * pointless but harmless — the client drops them and the entry still loads.
 */
const SOFT_MANAGED_HEADERS = new Set(["accept", "content-type", "mcp-protocol-version", "mcp-session-id"]);

function validateMcpHeaders(
  headers: Record<string, string>,
  problems: string[],
  reports: PluginReportItem[],
): void {
  const seenLower = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    try {
      assertValidHttpHeaderName(name);
      assertValidHttpHeaderValue(value);
    } catch (error) {
      problems.push(`invalid header "${name}": ${errorMessage(error)}`);
    }
    const lower = name.toLowerCase();
    if (HARD_BLOCKED_HEADERS.has(lower)) {
      problems.push(`header "${lower}" is managed by the client; declare other headers instead.`);
    } else if (SOFT_MANAGED_HEADERS.has(lower)) {
      reports.push({
        severity: "warning",
        message: `header "${lower}" is managed by the client and will be dropped; the entry still loads.`,
      });
    }
    if (seenLower.has(lower)) {
      problems.push(`header "${name}" is repeated under different casing.`);
    }
    seenLower.add(lower);
  }
}

/** stdio `command` is one executable token: a bare name or a "./"-relative path. */
export function isSingleExecutableToken(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("./")) return true;
  return !/[\s/]/.test(trimmed);
}

/** cwd forms: "./", ${PLUGIN_ROOT}-rooted, or ${PLUGIN_DATA}-rooted, inside the boundary. */
export function validCwdForm(cwd: string): boolean {
  if (cwd.startsWith("./")) return true;
  if (cwd === "${PLUGIN_ROOT}" || cwd.startsWith("${PLUGIN_ROOT}/")) return true;
  if (cwd === "${PLUGIN_DATA}" || cwd.startsWith("${PLUGIN_DATA}/")) return true;
  return false;
}

/**
 * Plugin names: 1-64 chars of [a-z0-9-.] starting/ending alphanumeric,
 * no consecutive hyphens or periods.
 */
export function validatePluginName(name: string): boolean {
  if (name.length < 1 || name.length > 64) return false;
  if (!/^[a-z0-9.-]+$/.test(name)) return false;
  if (!/^[a-z0-9]/.test(name) || !/[a-z0-9]$/.test(name)) return false;
  if (name.includes("--") || name.includes("..")) return false;
  return true;
}

/** Slugify a user-supplied server/plugin name into a valid plugin name. */
export function slugifyPluginName(input: string): string {
  const slugged = trimNonAlnumEdges(
    input
      .toLowerCase()
      .replace(/[^a-z0-9.]+/g, "-")
      .replace(/--+/g, "-")
      .replace(/\.\.+/g, "."),
  ).slice(0, 64);
  if (validatePluginName(slugged)) return slugged;
  return "plugin";
}

/** Trim leading/trailing characters outside [a-z0-9] (regex-free, linear). */
function trimNonAlnumEdges(input: string): string {
  const keep = (char: string): boolean => (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
  let start = 0;
  let end = input.length;
  while (start < end && !keep(input[start] ?? "")) start += 1;
  while (end > start && !keep(input[end - 1] ?? "")) end -= 1;
  return input.slice(start, end);
}

function isStringRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.values(value).every((item) => typeof item === "string");
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The author this client can read, from any author shape a newer manifest may
 * use: a string, an object with extra fields, or an array of either. Keeps the
 * known string fields; the first readable name in an array wins.
 */
function authorFromValue(value: unknown): PluginManifestAuthor | undefined {
  if (typeof value === "string") {
    const name = value.trim();
    return name ? { name } : undefined;
  }
  if (Array.isArray(value)) {
    const authors: PluginManifestAuthor[] = [];
    for (const entry of value) {
      const author = authorFromValue(entry);
      if (author) authors.push(author);
    }
    return authors.find((author) => author.name) ?? authors[0];
  }
  if (!isRecord(value)) return undefined;
  const author: PluginManifestAuthor = {};
  for (const field of ["name", "email", "url"] as const) {
    const item = value[field];
    if (typeof item === "string") author[field] = item;
  }
  return Object.keys(author).length > 0 ? author : undefined;
}

/** Parse text as a JSON object; returns undefined for anything else. */
export function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isRecord(parsed) ? parsed : undefined;
}
