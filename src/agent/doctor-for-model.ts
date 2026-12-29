import type { McpErrorCategory } from "../mcp/errors";
import type { PluginReportItem } from "../plugins/manifest";
import { REDACTED_VALUE, redactText } from "../privacy/redaction";
import { MIN_SECRET_LENGTH } from "../settings-secrets";
import type { IgnoreMatcher } from "../vault/ignore";
import { buildDoctorReport, type DoctorInput } from "./doctor-report";

/**
 * The `/doctor` report as text for the model (the `diagnostics` tool). It goes
 * to the model provider, so it holds less than the panel: no secret, no URL
 * past the host (servers put keys in the path and the query), and no private
 * path. An error text from outside can hold all three in any spelling, so it
 * is never sent: only the kind of failure and a known code. A name that the user
 * or a server chose stays, but not when it is itself an ignored path (no rule can
 * find a path inside free text). A stored secret and what the name shares with a
 * server's settings are cut out, and an address in it ends at the host. The report
 * adds the names of the MCP tools the user's filter hides.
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

/** The model has its own tool list, and raw event names do not explain a problem. */
const SKIPPED_SECTIONS: ReadonlySet<string> = new Set(["Tools", "Debug"]);
/** The session file is in the plugin folder, which no tool can read; its name or id says nothing about a problem. */
const SKIPPED_ROWS: ReadonlySet<string> = new Set(["Session", "File"]);

export function doctorReportForModel(input: DoctorInput, options: DoctorForModelOptions): string {
  // A server may name a tool after a note, and a package server is named `<package>: <name>`.
  const visible = (name: string): string => (plain(name).split(/:\s+/).concat(plain(name)).some((part) => options.isIgnored(part)) ? PRIVATE_PATH : addressToHost(name));
  // What is in an ignored folder is counted, not listed.
  const plugins = input.plugins
    .filter((plugin) => plugin.builtin || !options.isIgnored(plugin.rootPath))
    .map((plugin) => {
      const forModel = (item: PluginReportItem): PluginReportItem => skillReportForModel(item, plugin.rootPath, options.isIgnored);
      return {
        ...plugin,
        name: plugin.builtin ? plugin.name : visible(plugin.name),
        skills: plugin.skills.filter((skill) => !skill.filePath || !options.isIgnored(skill.filePath)),
        skillReports: plugin.skillReports.map(forModel),
        reports: plugin.reports.map(forModel),
      };
    });
  const privatePlugins = input.plugins.length - plugins.length;
  const { diagnostics, catalog } = input;
  const servers = diagnostics.resources.mcpServers;
  const report = buildDoctorReport({
    ...input,
    plugins,
    // A profile name can hold a quote, and this sentence has only one name in it.
    lostProfile: input.lostProfile?.replace(/"([\s\S]+)"/, (_all, name: string) => `"${visible(name)}"`),
    pluginsFolder: visible(input.pluginsFolder),
    catalog: { ...catalog, lastError: catalog.lastError === null ? null : failure(catalog.lastError) },
    diagnostics: {
      ...diagnostics,
      model: visible(diagnostics.model),
      resources: {
        ...diagnostics.resources,
        mcpServers: servers.map((server) => ({
          ...server,
          serverName: visible(server.serverName),
          url: hostOnly(server.url),
          ...(server.status === "error" ? { error: failure(server.error, server.errorCategory), errorCategory: undefined } : {}),
          // The server writes the scope; that one is set is enough here.
          ...(server.oauth ? { oauth: { ...server.oauth, scope: server.oauth.scope ? "(set)" : "", authorizationServer: server.oauth.authorizationServer && hostOnly(server.oauth.authorizationServer) } } : {}),
        })),
      },
      // The error of a run is the provider's text, and can quote a key that the settings no longer hold.
      state: { ...diagnostics.state, lastError: null },
    },
  });
  const sections = report.sections
    .filter((section) => !SKIPPED_SECTIONS.has(section.title))
    .map((section) => ({ ...section, rows: section.rows.filter(([key]) => !SKIPPED_ROWS.has(key) && !key.startsWith("MCP tools: ")) }));
  // A secret that is almost nothing in plain form (`%20%20`) would only garble the text.
  const secrets = options.secrets.map(plain).filter((secret) => secret.trim().length >= MIN_SECRET_LENGTH).sort((left, right) => right.length - left.length);
  const settingsRuns = keyRuns([...options.secrets, ...[...servers, ...input.plugins.flatMap((plugin) => plugin.mcpServers)].flatMap(serverTexts)]);
  const value = (text: string): string => {
    // Our own sentences put every name in quotes.
    const named = text.replace(/"([^"]+)"/g, (_all, name: string) => `"${visible(name)}"`);
    // By value first: a pattern or the length limit could split a secret, and the rest would no longer match.
    // An address goes before and after: a decoded space would end it early, and decoding can show a new one.
    const readable = plain(named.replace(URL_PATTERN, "$1$2"));
    const known = secrets.reduce((rest, secret) => rest.replaceAll(secret, REDACTED_VALUE), readable).replace(URL_PATTERN, "$1$2");
    return redactText(withoutKeyRuns(known, settingsRuns), { maxLength: MAX_VALUE_CHARS, redactHighEntropy: true }).replace(/[\r\n\u2028\u2029]+/g, " ");
  };
  // The label stays as it is: `MCP auth: <name>` would read as a secret. The name after it is free text.
  const rowKey = (key: string): string => key.replace(/^(MCP \w+: )?([\s\S]*)$/, (_all, label: string | undefined, name: string) => (label ? label + value(visible(name)) : value(name)));
  const rows = (entries: ReadonlyArray<[string, string]>): string[] => entries.map(([key, text]) => `- ${rowKey(key)}: ${value(text)}`);

  const lines = [
    report.problems.length === 0 ? "Status: no problems found." : `Status: ${report.problems.length} problem(s).`,
    ...report.problems.map((problem) => `- ${problem.severity}: ${value(problem.text)} Fix: ${value(problem.fix)}`),
    "",
    `Plugins and MCP servers as loaded at ${options.loadedAt ?? "(not loaded yet)"}. They load again when the user sends the next message, so a fix shows then, not in this turn.`,
    "The error of an earlier message and the full error text of a server are not in this report. The chat and /doctor show them to the user, so ask for them if you need them.",
    "",
    "## Overview",
    ...rows(report.essentials),
    ...report.notes.map((note) => `- Note: ${value(note)}`),
    ...(privatePlugins > 0 ? [`- Note: ${privatePlugins} agent plugin(s) in an ignored folder are not shown.`] : []),
  ];
  // Before the details: the tool cuts a long report at its end.
  const hidden = servers.filter((server) => server.hiddenToolNames?.length);
  if (hidden.length > 0) {
    // Each name on its own: one value is cut at a length that a large server's list passes.
    lines.push("", "## MCP tools the user's filter hides", ...hidden.map((server) => `- ${value(visible(server.serverName))}: ${(server.hiddenToolNames ?? []).map((name) => value(visible(name))).join(", ")}`));
  }
  for (const section of sections) lines.push("", `## ${section.title} (${value(section.summary)})`, ...rows(section.rows));
  return lines.join("\n");
}

/**
 * The loader names a skill it skipped as `skills/<name>/SKILL.md`; an ignored
 * one still counts, but has no name. A YAML error quotes lines of the file, so
 * only its position stays.
 */
function skillReportForModel(item: PluginReportItem, rootPath: string, isIgnored: IgnoreMatcher): PluginReportItem {
  const file = /^skills\/[^/]+\/SKILL\.md/.exec(item.message)?.[0];
  if (file && isIgnored(`${rootPath}/${file}`)) return { ...item, message: "a skill with an ignored path did not load." };
  // The text of withBuiltinPackage in src/plugins/builtin-package.ts.
  const leftover = /^The folder (.+) is a leftover/.exec(item.message)?.[1];
  if (leftover && isIgnored(leftover)) return { ...item, message: item.message.replace(leftover, PRIVATE_PATH) };
  const problem = "frontmatter is not valid YAML";
  const start = item.message.indexOf(`${problem} (`);
  if (start < 0) return item;
  const position = / at line \d+, column \d+/.exec(item.message.slice(start))?.[0] ?? "";
  return { ...item, message: `${item.message.slice(0, start)}${problem}${position}. Skill skipped.` };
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
