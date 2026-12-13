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
