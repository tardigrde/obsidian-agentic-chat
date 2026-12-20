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

/** A URL as the chat shows it: a `user:password@` part is a credential. */
export function redactUrlUserinfo(value: string): string {
  return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/i, "$1[redacted]@");
}

// The authority ends at `/`, `?`, `#`, or `\` (the parser reads a backslash
// as a path delimiter in http URLs), so an `@` after them is not userinfo.
const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#\\]*)@/i;

/**
 * Split `user:pass@` out of any URL. The common `scheme://user:pass@host`
 * form is cut by string surgery; other parser-accepted spellings fall back to
 * the URL parser so no userinfo stays in the URL.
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

/**
 * Whether two URLs reach the same server (scheme, host, and port; userinfo and
 * path do not count). Stored URL credentials belong to one server: a change
 * of server must not carry them along (RW-13). Unparseable text compares as text.
 */
export function sameUrlOrigin(a: string, b: string): boolean {
  const origin = (value: string) => {
    try {
      return new URL(value.trim()).origin.toLowerCase();
    } catch {
      return value.trim().toLowerCase();
    }
  };
  return origin(a) === origin(b);
}

/** Put stored `user:pass` (percent-encoded as typed) back into a URL in memory only. */
export function urlWithUserinfo(url: string, credentials: string | undefined): string {
  const text = url.trim();
  const value = credentials?.trim() ?? "";
  if (!text || !value || splitUrlUserinfo(text).userinfo) return text;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text);
  if (scheme) return `${scheme[0]}${value}@${text.slice(scheme[0].length)}`;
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

/** Remove trailing copies of one character without a super-linear regex. */
export function trimTrailingChar(value: string, char: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) end -= 1;
  return value.slice(0, end);
}

/** Proxy URL spelling kept for callers that name the proxy authority explicitly. */
export const splitProxyUserinfo = splitUrlUserinfo;

/** The URL a proxied connection dials: the stored URL with its credentials put back in memory only. */
export function proxyConnectionUrl(settings: { proxyUrl: string; noProxy?: string; proxyCredentials?: string }): string {
  return urlWithUserinfo(settings.proxyUrl, settings.proxyCredentials);
}
