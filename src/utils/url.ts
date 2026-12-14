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
