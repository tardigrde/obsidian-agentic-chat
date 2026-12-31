import type { McpErrorCategory } from "../mcp/errors";
import type { McpServerDiagnostic } from "../mcp/tools";
import type { PluginReportItem } from "../plugins/manifest";
import { REDACTED_VALUE, redactText } from "../privacy/redaction";
import { MIN_SECRET_LENGTH } from "../settings-secrets";
import type { IgnoreMatcher } from "../vault/ignore";
import type { LoadedPlugin } from "../plugins/loader";
import { projectPluginReport, type ReportSanitizer } from "./doctor-plugin-report";
import { buildDoctorReport, type DoctorInput } from "./doctor-report";

/**
 * The `/doctor` report as text for the model (the `diagnostics` tool). It goes to
 * the model provider, so `forModel` first makes a clean copy of the input: it
 * names each field it takes, and cleans every text from outside. A field it does
 * not name is not sent. The report itself is the one the user sees.
 */
export interface DoctorForModelOptions {
  /** Secret values the settings hold now. */
  secrets: readonly string[];
  isIgnored: IgnoreMatcher;
  /** When plugins and MCP servers were last loaded. */
  loadedAt: string | null;
}

const PRIVATE_PATH = "[private path]";
const MAX_VALUE_CHARS = 2_000;
const FAILURES: Record<McpErrorCategory, string> = {
  auth: "the sign-in or the key is missing or refused",
  http: "the server answered with an error",
  network: "no connection to the server",
  protocol: "the answer is not a valid MCP message",
  timeout: "no answer in time",
  unknown: "the request failed",
};
/** A fixed list: a free `ERR_...` pattern would pass text that the server chose. */
const NETWORK_CODES: ReadonlySet<string> = new Set([
  "ERR_ADDRESS_UNREACHABLE", "ERR_CERT_AUTHORITY_INVALID", "ERR_CERT_COMMON_NAME_INVALID", "ERR_CERT_DATE_INVALID",
  "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET", "ERR_CONNECTION_TIMED_OUT", "ERR_INTERNET_DISCONNECTED",
  "ERR_NAME_NOT_RESOLVED", "ERR_PROXY_CONNECTION_FAILED", "ERR_SSL_PROTOCOL_ERROR",
  "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENOTFOUND", "ETIMEDOUT",
]);
const URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s"'<>/?#\\]*@)?([^\s"'<>/?#\\@]+)[^\s"'<>]*/gi;

/** Where an address starts in a name. A web address connects without `//` and with `\\` too. */
const ADDRESSES: readonly RegExp[] = [
  /(?:http|ws)s?:(?=\S)/i,
  // A space around the colon. "(" starts the text put in an address's place.
  /(?:http|ws)s?\s*:\s*(?![\\/]{2})(?=[^\s(])/i,
  /(?:[a-z][a-z0-9+.-]{0,30}:)?[\\/]{2}/i,
];
/** A shorter run that a name and a server's settings share is only a word (`mcp`, `region`). */
const KEY_RUN_CHARS = 8;

/** The name of a header, a URL parameter, or a cookie that holds a key. */
const CREDENTIAL_NAME = /auth|token|key|secret|pass|pwd|cookie|session|cred|sig|jwt|bearer|csrf|private|api|(?:(?:^|[._-])sid$)/i;

/** The model has its own tool list, and raw event names do not explain a problem. */
const SKIPPED_SECTIONS: ReadonlySet<string> = new Set(["Tools", "Debug"]);
/** The session file is in the plugin folder, which no tool can read; its name or id says nothing about a problem. */
const SKIPPED_ROWS: ReadonlySet<string> = new Set(["Session", "File"]);
/** `(none)` would say that no request failed. */
const REPLACED_ROWS: Readonly<Record<string, string>> = { "Last error": "not shown here" };

function collapseRelativeSegments(path: string): string {
  const segments: string[] = [];
  for (const raw of path.replaceAll("\\", "/").split("/")) {
    if (!raw || raw === ".") continue;
    if (raw === "..") segments.pop();
    else segments.push(raw);
  }
  return segments.join("/");
}

function urlCredentialValues(address: string | undefined): string[] {
  if (!address) return [];
  try {
    const parsed = new URL(address);
    const out: string[] = [];
    if (parsed.password) out.push(parsed.password);
    for (const [param, value] of parsed.searchParams.entries()) {
      if (value && CREDENTIAL_NAME.test(param)) out.push(value);
    }
    return out;
  } catch {
    return [];
  }
}

function headerCredentialValues(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out = new Set<string>([trimmed]);
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9._-]*\s+/i, "").replace(/^["']|["']$/g, "");
  if (withoutScheme) out.add(withoutScheme);
  for (const segment of trimmed.split(/[;,]+/)) {
    const eq = segment.indexOf("=");
    // A cookie also holds plain settings: `theme=dark` must not cut every "dark".
    if (eq < 0 || !CREDENTIAL_NAME.test(segment.slice(0, eq).trim())) continue;
    const value = segment.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (value) out.add(value);
  }
  return [...out];
}

function credentialValuesFromServer(server: {
  url?: string;
  headers?: Record<string, string>;
  oauth?: { authorizationServer?: string };
}): string[] {
  const out: string[] = [];
  for (const address of [server.url, server.oauth?.authorizationServer]) {
    out.push(...urlCredentialValues(address));
  }
  for (const [key, raw] of Object.entries(server.headers ?? {})) {
    if (!CREDENTIAL_NAME.test(key.trim()) || !raw) continue;
    out.push(...headerCredentialValues(raw));
  }
  return out;
}

interface ModelSanitizer extends ReportSanitizer {
  /** Free text: secrets are cut, and each address ends at its host. */
  scrub: (raw: string) => string;
}

function createSanitizer(input: DoctorInput, options: DoctorForModelOptions): ModelSanitizer {
  const allServers = [
    ...input.diagnostics.resources.mcpServers,
    ...input.plugins.flatMap((plugin) => plugin.mcpServers),
  ];
  const serverCredentials = allServers.flatMap((server) => credentialValuesFromServer(server));
  // A secret that is almost nothing in plain form (`%20%20`) would only garble the text.
  const secrets = [...options.secrets, ...serverCredentials]
    .map(plain)
    .filter((secret) => secret.trim().length >= MIN_SECRET_LENGTH)
    .sort((left, right) => right.length - left.length);
  const settingsRuns = keyRuns([...options.secrets, ...allServers.flatMap(serverTexts)]);

  // By value first: a pattern or the length limit could split a secret, and the rest would no longer match.
  // An address goes before and after: a decoded space would end it early, and decoding can show a new one.
  const scrub = (raw: string): string => {
    const readable = plain(raw.replace(URL_PATTERN, "$1$2"));
    const known = secrets.reduce((rest, secret) => rest.replaceAll(secret, REDACTED_VALUE), readable).replace(URL_PATTERN, "$1$2");
    return redactText(withoutKeyRuns(known, settingsRuns), { maxLength: MAX_VALUE_CHARS, redactHighEntropy: true }).replace(/[\r\n\u2028\u2029]+/g, " ");
  };

  // A server may name a tool after a note, and a package server is named `<package>: <name>`.
  const visible = (name: string): string => {
    const decoded = plain(name);
    const parts = [...decoded.split(/:(?![\\/]{2})\s*/), decoded];
    const ignored = parts.some((part) => options.isIgnored(part) || options.isIgnored(collapseRelativeSegments(part)));
    return ignored ? PRIVATE_PATH : addressToHost(name);
  };

  return {
    isIgnored: options.isIgnored,
    scrub,
    name: (raw: string): string => scrub(visible(raw)),
  };
}

interface ProjectedPlugins {
  plugins: LoadedPlugin[];
  privateCount: number;
  hiddenServerIds: ReadonlySet<string>;
}

/** What is in an ignored folder is counted, not listed. */
function projectPlugins(input: DoctorInput, sanitize: ModelSanitizer): ProjectedPlugins {
  const hiddenServerIds = new Set<string>();
  const plugins: LoadedPlugin[] = [];
  let privateCount = 0;
  for (const plugin of input.plugins) {
    if (!plugin.builtin && sanitize.isIgnored(plugin.rootPath)) {
      privateCount += 1;
      for (const server of plugin.mcpServers) hiddenServerIds.add(server.id);
      continue;
    }
    const report = (item: PluginReportItem): PluginReportItem => ({ severity: item.severity, message: projectPluginReport(item, plugin.rootPath, sanitize) });
    const name = plugin.builtin ? plugin.name : sanitize.name(plugin.name);
    plugins.push({
      name,
      rootPath: "",
      ...(plugin.builtin ? { builtin: true } : {}),
      enabled: plugin.enabled,
      auditStatus: plugin.auditStatus,
      manifestProblem: null,
      mcpValidation: null,
      mcpServers: [],
      skills: plugin.skills
        .filter((skill) => !skill.filePath || !sanitize.isIgnored(skill.filePath))
        .map((skill) => ({ name: sanitize.name(skill.name), description: "", content: "", filePath: "" })),
      skillReports: (plugin.skillReports ?? []).map(report),
      reports: (plugin.reports ?? []).map(report),
    });
  }
  return { plugins, privateCount, hiddenServerIds };
}

function projectServers(
  servers: readonly McpServerDiagnostic[],
  hiddenServerIds: ReadonlySet<string>,
  sanitize: ModelSanitizer,
): McpServerDiagnostic[] {
  return servers
    .filter((server) => !hiddenServerIds.has(server.serverId))
    .map((server) => ({
      serverId: "",
      serverName: sanitize.name(server.serverName),
      url: sanitize.scrub(hostOnly(server.url)),
      status: server.status,
      ...(server.status === "error" ? { error: failure(server.error, server.errorCategory) } : {}),
      authType: server.authType,
      approval: server.approval,
      checkedAt: server.checkedAt,
      toolCount: server.toolCount,
      remoteToolCount: server.remoteToolCount,
      toolNames: [],
      hiddenToolNames: (server.hiddenToolNames ?? []).map((tool) => sanitize.name(tool)),
      ...(server.oauth
        ? {
            oauth: {
              hasAccessToken: server.oauth.hasAccessToken,
              hasRefreshToken: server.oauth.hasRefreshToken,
              expiresAt: server.oauth.expiresAt,
              // The server writes the scope; that one is set is enough here.
              scope: server.oauth.scope ? "(set)" : "",
              authorizationServer: server.oauth.authorizationServer && sanitize.scrub(hostOnly(server.oauth.authorizationServer)),
            },
          }
        : {}),
    }));
}

function projectLostProfile(raw: string | undefined, sanitize: ModelSanitizer): string | undefined {
  // A profile name can hold a quote, and this sentence has only one name in it.
  return raw && raw.replace(/"([\s\S]+)"/, (_all, name: string) => `"${sanitize.name(name)}"`);
}

/** The input with only what the model may read. It names each field, so a new one stays out until someone adds it here. */
function forModel(input: DoctorInput, plugins: LoadedPlugin[], mcpServers: McpServerDiagnostic[], sanitize: ModelSanitizer): DoctorInput {
  const { diagnostics: d, catalog } = input;
  return {
    plugins,
    pluginsFolder: sanitize.name(input.pluginsFolder),
    lostProfile: projectLostProfile(input.lostProfile, sanitize),
    catalog: {
      fetchedAt: catalog.fetchedAt,
      outdated: catalog.outdated,
      models: catalog.models,
      failedAttempts: catalog.failedAttempts,
      lastError: catalog.lastError === null ? null : failure(catalog.lastError),
    },
    sessionCostUsd: input.sessionCostUsd,
    subagentCostUsd: input.subagentCostUsd,
    priceUnknown: input.priceUnknown,
    hasApiKey: input.hasApiKey,
    webSearchWithoutKey: input.webSearchWithoutKey,
    builtinSkillNames: input.builtinSkillNames,
    deprecations: input.deprecations?.map((entry) => ({
      id: entry.id,
      what: sanitize.scrub(entry.what),
      replacement: entry.replacement && sanitize.scrub(entry.replacement),
      removeIn: entry.removeIn,
    })),
    capabilities: input.capabilities,
    experimentsOn: input.experimentsOn?.map((label) => sanitize.scrub(label)),
    now: input.now,
    diagnostics: {
      session: { id: null, path: null, name: null, messageCount: d.session.messageCount },
      provider: d.provider,
      model: sanitize.name(d.model),
      contextWindow: d.contextWindow,
      thinkingLevel: d.thinkingLevel,
      mode: d.mode,
      approval: d.approval,
      tools: [],
      resources: { ...d.resources, mcpServers },
      observability: d.observability,
      // The error of a run is the provider's text, and can quote a key that the settings no longer hold.
      state: { ...d.state, lastError: null },
      recentEvents: [],
    },
  };
}

export function doctorReportForModel(input: DoctorInput, options: DoctorForModelOptions): string {
  const sanitize = createSanitizer(input, options);
  const { plugins, privateCount, hiddenServerIds } = projectPlugins(input, sanitize);
  const servers = projectServers(input.diagnostics.resources.mcpServers, hiddenServerIds, sanitize);
  const report = buildDoctorReport(forModel(input, plugins, servers, sanitize));
  const rows = (entries: ReadonlyArray<[string, string]>): string[] =>
    entries.filter(([key]) => !SKIPPED_ROWS.has(key) && !key.startsWith("MCP tools: ")).map(([key, text]) => `- ${key}: ${REPLACED_ROWS[key] ?? text}`);

  const lines = [
    report.problems.length === 0 ? "Status: no problems found." : `Status: ${report.problems.length} problem(s).`,
    ...report.problems.map((problem) => `- ${problem.severity}: ${problem.text} Fix: ${problem.fix}`),
    "",
    `Plugins and MCP servers as loaded at ${options.loadedAt ?? "(not loaded yet)"}. They load again when the user sends the next message, so a fix shows then, not in this turn.`,
    "The error of an earlier message and the full error text of a server are not in this report. The chat and /doctor show them to the user, so ask for them if you need them.",
    "",
    "## Overview",
    ...rows(report.essentials),
    ...report.notes.map((note) => `- Note: ${note}`),
    ...(privateCount > 0 ? [`- Note: ${privateCount} agent plugin(s) in an ignored folder are not shown.`] : []),
  ];
  // Before the details: the tool cuts a long report at its end.
  const hidden = servers.filter((server) => server.hiddenToolNames?.length);
  if (hidden.length > 0) {
    lines.push("", "## MCP tools the user's filter hides", ...hidden.map((server) => `- ${server.serverName}: ${server.hiddenToolNames?.join(", ")}`));
  }
  for (const section of report.sections) {
    if (!SKIPPED_SECTIONS.has(section.title)) lines.push("", `## ${section.title} (${section.summary})`, ...rows(section.rows));
  }
  return lines.join("\n");
}

/** Enough for every spelling a person or a server writes; a hostile one must not loop for long. */
const MAX_DECODE_PASSES = 8;

/**
 * One spelling for a name and a secret: percent codes decoded, also when encoded
 * many times, and letters composed. A code that is no text stays as it is. Other
 * disguises (fullwidth, HTML codes, invisible characters) are out of scope: CMD-18.
 */
function plain(text: string): string {
  let current = text;
  for (let pass = 0; pass < MAX_DECODE_PASSES && current.includes("%"); pass += 1) {
    // `%25252B` is `+` encoded three times: `%25` is the percent sign itself.
    current = current.replace(/%(?:25)+(?=[0-9a-f]{2})/gi, "%").replace(/%[0-7][0-9a-f]|(?:%[89a-f][0-9a-f])+/gi, decodeCodes);
  }
  return current.normalize("NFC");
}

function decodeCodes(codes: string): string {
  try {
    return decodeURIComponent(codes);
  } catch {
    return codes;
  }
}

/** A name ends at the host of an address in it. No rule can tell where the path stops: it can hold a space or a quote. */
function addressToHost(name: string): string {
  // A URL parser drops these too.
  const text = plain(name).replace(/[\t\r\n]+/g, "");
  const found = ADDRESSES.map((pattern) => text.search(pattern)).filter((index) => index >= 0);
  const at = found.length > 0 ? Math.min(...found) : -1;
  return at < 0 ? name : text.slice(0, at) + hostOnly(text.slice(at));
}

/** What a server's settings hold beside its host: a package file and an address can both have a key in them. */
function serverTexts(server: { url: string; headers?: Readonly<Record<string, string>>; oauth?: { authorizationServer?: string } }): string[] {
  const addresses = [server.url, server.oauth?.authorizationServer].flatMap((address) => (address ? addressTexts(address) : []));
  return [...Object.values(server.headers ?? {}), ...addresses];
}

function addressTexts(address: string): string[] {
  try {
    const { username, password, pathname, search, hash } = new URL(address);
    return [username, password, pathname + search + hash];
  } catch {
    return [address];
  }
}

/** Every run of `KEY_RUN_CHARS` characters in the settings. */
function keyRuns(texts: readonly string[]): ReadonlySet<string> {
  const runs = new Set<string>();
  for (const text of texts.map(plain)) {
    for (let at = 0; at + KEY_RUN_CHARS <= text.length; at += 1) runs.add(text.slice(at, at + KEY_RUN_CHARS));
  }
  return runs;
}

/**
 * Cuts what the text shares with the settings when it has a digit. A key can stand
 * in a cookie, in JSON, or in a path, so nothing here reads the format around it.
 * A harmless `eu-west-1` goes too; a key with no digit stays, unless the settings
 * hold it as a secret.
 */
function withoutKeyRuns(text: string, runs: ReadonlySet<string>): string {
  let result = "";
  let shared = "";
  let sharedEnd = 0;
  for (let at = 0; at <= text.length; at += 1) {
    if (runs.has(text.slice(at, at + KEY_RUN_CHARS))) sharedEnd = at + KEY_RUN_CHARS;
    if (at < sharedEnd) {
      shared += text.charAt(at);
      continue;
    }
    result += (/\d/.test(shared) ? REDACTED_VALUE : shared) + text.charAt(at);
    shared = "";
  }
  return result;
}

/** Parsed, not matched: `https:host/path` and `https:\\host` connect too. */
function hostOnly(address: string): string {
  try {
    const { protocol, host } = new URL(address);
    return host ? `${protocol}//${host}` : "(not a valid URL)";
  } catch {
    return "(not a valid URL)";
  }
}

/** What the model reads in place of an error text from outside. */
function failure(error = "", category: McpErrorCategory = "unknown"): string {
  const code = /\bHTTP [1-5]\d\d\b/.exec(error)?.[0] ?? error.match(/\b[A-Z_]+\b/g)?.find((word) => NETWORK_CODES.has(word));
  return code ? `${FAILURES[category]} (${code})` : FAILURES[category];
}
