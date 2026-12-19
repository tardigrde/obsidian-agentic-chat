/**
 * Shared proxy configuration for every plugin-owned egress path (chat/model
 * requests, MCP servers, observability export). Each subsystem persists its own
 * {@link ProxySettings} pair and may inherit the global network proxy when its
 * own is empty — this module owns the shape, normalization, and that fallback.
 */
export interface ProxySettings {
  /** Optional HTTP proxy URL (`http://host:port`). Empty disables the proxy. */
  proxyUrl: string;
  /** Comma-separated hosts/domains that bypass the proxy. */
  noProxy: string;
  /**
   * Runtime-only `user:pass` (still percent-encoded) for {@link proxyUrl},
   * hydrated from Obsidian secretStorage. The proxied fetcher puts it back
   * into the URL in memory; it is never persisted (see {@link StoredProxySettings}).
   */
  proxyCredentials?: string;
}

/**
 * A proxy pair as the settings hold it. Credentials typed into the URL are
 * moved into Obsidian secret storage on save; data.json keeps only the URL
 * without userinfo and the secret id (#471).
 */
export interface StoredProxySettings extends ProxySettings {
  /**
   * Secret id in Obsidian secretStorage for the proxy userinfo. Optional so a
   * pre-#471 shape stays valid; `ensureSecretRefs` fills the scope default.
   */
  proxyCredentialsSecretId?: string;
}

export const NETWORK_PROXY_CREDENTIALS_SECRET_ID = "agentic-chat-network-proxy-credentials";
export const MCP_PROXY_CREDENTIALS_SECRET_ID = "agentic-chat-mcp-proxy-credentials";
export const OBSERVABILITY_PROXY_CREDENTIALS_SECRET_ID = "agentic-chat-observability-proxy-credentials";

export const DEFAULT_PROXY_SETTINGS: Readonly<ProxySettings> = {
  proxyUrl: "",
  noProxy: "localhost,127.0.0.1,::1",
};

/** A persisted proxy secret id, or the scope's default when absent or blank. */
export function proxySecretIdSetting(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/**
 * Settings-input example. Plain http is the ONLY proxy scheme
 * {@link normalizeProxyUrl} accepts (the tunnel dials the proxy over a plain
 * TCP socket), so the example deliberately shows that scheme.
 */
export const PROXY_URL_EXAMPLE = "http://192.0.2.10:3128"; // NOSONAR: intentional http literal — see docstring above.

/** Normalize a user-entered proxy URL to a canonical http:// URL; anything else collapses to "". */
export function normalizeProxyUrl(input: string | undefined): string {
  if (!input) return "";
  const trimmed = input.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:") return "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

/**
 * Normalize a bypass list: lowercase, split on commas/whitespace, dedupe.
 * An empty or fully-invalid list falls back to the default local bypasses.
 */
export function normalizeNoProxy(input: string | undefined, fallback: string = DEFAULT_PROXY_SETTINGS.noProxy): string {
  if (!input) return fallback;
  const seen = new Set<string>();
  const values = input
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && /^[a-z0-9.*:[\]_-]+$/.test(part))
    .filter((part) => {
      if (seen.has(part)) return false;
      seen.add(part);
      return true;
    });
  return values.length > 0 ? values.join(",") : fallback;
}

/**
 * A subsystem-specific proxy pair wins when it sets its own proxy URL;
 * otherwise the subsystem inherits the global network proxy wholesale.
 */
export function effectiveProxy(override: ProxySettings, base: ProxySettings): ProxySettings {
  return override.proxyUrl
    ? { proxyUrl: override.proxyUrl, noProxy: override.noProxy, proxyCredentials: override.proxyCredentials }
    : { proxyUrl: base.proxyUrl, noProxy: base.noProxy, proxyCredentials: base.proxyCredentials };
}

// The authority ends at `/`, `?`, `#`, or `\` (the parser reads a backslash
// as a path delimiter in http URLs), so an `@` after them is not userinfo.
const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#\\]*)@/i;

/**
 * Split `user:pass@` out of a proxy URL. The common `scheme://user:pass@host`
 * form is cut by string surgery, so the rest keeps the exact text the user
 * typed. Any other http spelling the URL parser accepts (`http:/u:p@host`,
 * `http:u:p@host`, backslashes) falls back to the parser, so no accepted
 * spelling keeps credentials in the URL. No userinfo: the URL comes back
 * unchanged with empty userinfo.
 */
export function splitUrlUserinfo(url: string): { url: string; userinfo: string } {
  const match = URL_USERINFO.exec(url);
  if (match) return { url: match[1] + url.slice(match[0].length), userinfo: match[2] };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { url, userinfo: "" };
  }
  if (!parsed.username && !parsed.password) return { url, userinfo: "" };
  const userinfo = parsed.password ? `${parsed.username}:${parsed.password}` : parsed.username;
  parsed.username = "";
  parsed.password = "";
  return { url: parsed.toString(), userinfo };
}

/** Proxy URL spelling kept for existing callers: same authority split as any URL. */
export const splitProxyUserinfo = splitUrlUserinfo;

/**
 * Put stored `user:pass` (percent-encoded as typed) back into a URL in memory
 * only. Userinfo already in the URL itself wins.
 */
export function urlWithUserinfo(url: string, credentials: string | undefined): string {
  const text = url.trim();
  const value = credentials?.trim() ?? "";
  if (!text || !value || splitUrlUserinfo(text).userinfo) return text;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text);
  if (scheme) return `${scheme[0]}${value}@${text.slice(scheme[0].length)}`;
  // Another spelling the http parser accepts (`http:/host`): set the parts.
  try {
    const parsed = new URL(text);
    const colon = value.indexOf(":");
    parsed.username = colon < 0 ? value : value.slice(0, colon);
    parsed.password = colon < 0 ? "" : value.slice(colon + 1);
    return parsed.toString();
  } catch {
    return text;
  }
}

/** The URL a proxied connection dials: the stored URL with its credentials put back in memory only. */
export function proxyConnectionUrl(settings: ProxySettings): string {
  return urlWithUserinfo(settings.proxyUrl, settings.proxyCredentials);
}
