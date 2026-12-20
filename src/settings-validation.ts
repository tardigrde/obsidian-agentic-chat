// Pure validators for typed settings. Each one answers "is this value valid?";
// when it is not, it returns a short note for the user. The row keeps the last
// valid value and shows the note at once. Nothing here changes a value.
//
// Why: a value the loader would heal or drop later (an empty allowlist, a
// dropped ignore rule, an erased proxy) looked saved while it was not. A typo
// must never silently widen access.

import { isUsableToolGlob, MAX_MCP_TOOL_GLOB_LENGTH, MAX_MCP_TOOL_GLOB_PATTERNS } from "./mcp/tool-filter";
import { normalizeMcpServerId } from "./mcp/settings";
import { MAX_VAULT_IGNORE_LENGTH } from "./vault/ignore";
import { compileGitignorePatternSource } from "./vault/glob-pattern";
import { maxUserDenyGlobs } from "./vault/file-system-sandbox";
import { parsePrivateRules } from "./vault/private-rules";
import { splitUrlUserinfo } from "./utils/url";
import { asciiHostPattern } from "./utils/host-policy";
import { isValidHttpHeaderName } from "./mcp/http-headers";

export type Validation = { ok: true } | { ok: false; message: string };

const OK: Validation = { ok: true };
const fail = (message: string): Validation => ({ ok: false, message });
const shown = (value: string): string => (value.length > 40 ? `${value.slice(0, 40)}…` : value);

/** Allowed hosts: hosts or `*.domain` only. An empty field is fine (it allows any public host). */
export function validateAllowedHosts(raw: string): Validation {
  const tokens = raw.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean);
  // Only separators would save as empty, which allows every public host.
  if (raw.trim() && tokens.length === 0) return fail("The list has no host name. Use example.com or *.example.com, or clear the field to allow every public host. Not saved.");
  for (const token of tokens) {
    // An international name is accepted: it is stored and matched as punycode.
    const ascii = asciiHostPattern(token);
    if (!ascii || !isAllowedHostPattern(ascii)) {
      return fail(`"${shown(token)}" is not a host name. Use example.com or *.example.com: no port, scheme or path. Not saved.`);
    }
  }
  return OK;
}

/** `*`, or dot-separated labels with an optional `*.`/`.` prefix. */
function isAllowedHostPattern(value: string): boolean {
  if (value === "*") return true;
  const bare = value.replace(/^(\*\.|\.)/, "");
  return bare.split(".").every((label) => /^[a-z0-9]+(?:-+[a-z0-9]+)*$/i.test(label));
}

/** Ignored paths: every rule must be one the matcher really applies. */
export function validateIgnoreRules(raw: string, configDir?: string): Validation {
  const { globs } = parsePrivateRules(raw);
  const max = maxUserDenyGlobs(configDir);
  if (globs.length > max) return fail(`Too many path rules: ${globs.length} (the limit is ${max}). Rules past the limit would be ignored, so nothing is saved.`);
  for (const glob of globs) {
    if (glob.length > MAX_VAULT_IGNORE_LENGTH) {
      return fail(`The rule "${shown(glob)}" is ${glob.length} characters (the limit is ${MAX_VAULT_IGNORE_LENGTH}). It would be ignored, so nothing is saved.`);
    }
    // A property rule (`key=value`) may hold a backslash in its value; only a path rule never matches one.
    if (glob.includes("\\") && !/^[^\s/\\*?=#[\]]+=/u.test(glob)) {
      return fail(`The rule "${shown(glob)}" has a backslash. A backslash never matches (a vault name cannot hold one): write / between folders. Not saved.`);
    }
    if (compileGitignorePatternSource(glob) === null) {
      return fail(`The rule "${shown(glob)}" has too many ** parts and would never match. Use one ** per rule. Not saved.`);
    }
  }
  return OK;
}

/** Proxy URL: empty, or an http:// URL (the only scheme the tunnel supports). */
export function validateProxyUrl(raw: string): Validation {
  const trimmed = raw.trim();
  if (!trimmed) return OK;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return fail("That is not a URL. Use http://host:port. Not saved.");
  }
  if (url.protocol !== "http:") return fail(`Only http:// proxies are supported, not ${url.protocol}// . Not saved.`);
  const userinfo = splitUrlUserinfo(trimmed).userinfo;
  if (/%/.test(userinfo) && /%(?![0-9a-f]{2})/i.test(userinfo)) {
    return fail("The proxy user name or password has a raw % sign. Write %25 for a literal percent sign. Not saved.");
  }
  return OK;
}

/** No-proxy list: host tokens only. */
export function validateNoProxy(raw: string): Validation {
  for (const token of raw.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean)) {
    if (!/^[a-z0-9.*:[\]_-]+$/i.test(token)) return fail(`"${shown(token)}" is not a host or domain. Not saved.`);
  }
  return OK;
}

/** Observability auth header name: empty, or one RFC token header name. */
export function validateHttpHeaderName(raw: string): Validation {
  const trimmed = raw.trim();
  if (!trimmed) return OK;
  return isValidHttpHeaderName(trimmed)
    ? OK
    : fail("Header names may contain only RFC token characters (for example X-OTel-Token). Not saved.");
}

/** Observability endpoint: empty, or an http(s) URL. */
export function validateHttpEndpoint(raw: string): Validation {
  const trimmed = raw.trim();
  if (!trimmed) return OK;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "https:" || url.protocol === "http:") return OK;
  } catch {
    // fall through to the note
  }
  return fail("Enter a full http:// or https:// URL. Not saved.");
}

/** A base URL that must not be empty (an empty value used to fall back to a default silently). */
export function validateRequiredHttpUrl(raw: string): Validation {
  if (!raw.trim()) return fail("Enter a URL. The last saved value stays.");
  return validateHttpEndpoint(raw);
}

/** Plugins folder: a vault-relative folder, no `..`, drive letter or backslash. */
export function validatePluginsFolder(raw: string): Validation {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return fail("Enter a folder inside the vault. The last saved value stays.");
  if (trimmed.startsWith("/") || trimmed.includes(":") || trimmed.includes("\\")) {
    return fail("Use a path inside the vault, like .agentic-plugins. No leading /, drive letter or backslash. Not saved.");
  }
  if (trimmed.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    return fail("The folder cannot contain empty, . or .. parts. Not saved.");
  }
  return OK;
}

/** MCP server name: not empty. */
export function validateServerName(raw: string): Validation {
  return raw.trim() ? OK : fail("Enter a name. The last saved name stays.");
}

/** MCP server id: already in its canonical form (lowercase letters, digits, underscore; up to 32). */
export function validateServerId(raw: string): Validation {
  const trimmed = raw.trim();
  if (!trimmed) return fail("Enter an id. The last saved id stays.");
  if (normalizeMcpServerId(trimmed) !== trimmed) {
    return fail(`Use lowercase letters, digits and underscores, up to 32 characters. "${normalizeMcpServerId(trimmed)}" is the closest valid id. Not saved.`);
  }
  return OK;
}

/** MCP tool globs: one per line, within the caps (extra lines were dropped without a word). */
export function validateToolGlobs(raw: string): Validation {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  if (lines.length > MAX_MCP_TOOL_GLOB_PATTERNS) {
    return fail(`Too many patterns: ${lines.length} (the limit is ${MAX_MCP_TOOL_GLOB_PATTERNS}). Not saved.`);
  }
  const long = lines.find((line) => line.length > MAX_MCP_TOOL_GLOB_LENGTH);
  if (long) return fail(`The pattern "${shown(long)}" is longer than ${MAX_MCP_TOOL_GLOB_LENGTH} characters. Not saved.`);
  const unusable = lines.find((line) => !isUsableToolGlob(line));
  if (unusable) return fail(`The pattern "${shown(unusable)}" cannot be applied (too many ** parts). It would be ignored, so nothing is saved.`);
  return OK;
}
