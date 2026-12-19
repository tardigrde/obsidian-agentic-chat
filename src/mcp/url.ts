/** URL identity for MCP servers: one rule for "the same server", used by the settings edit, the reconcile, and the runtime resolve. */
import { canonicalHost, mcpUrlTransportProblem } from "../utils/host-policy";
import { normalizeHttpsUrl } from "./oauth/values";

/** The settings editor keeps auth while the user finishes typing ("https://"). */
export function mcpCredentialResourceChanged(previousUrl: string, nextUrl: string): boolean {
  const previous = mcpCredentialResourceState(previousUrl);
  const next = mcpCredentialResourceState(nextUrl);
  if (previous.kind === "placeholder" && next.kind === "resource") return false;
  return resourceStatesChanged(previousUrl, nextUrl, previous, next);
}

/** For a persisted lastUrl: a half-typed placeholder is another endpoint, so it is a move. */
export function mcpPersistedResourceChanged(previousUrl: string, nextUrl: string): boolean {
  return resourceStatesChanged(previousUrl, nextUrl);
}

function resourceStatesChanged(
  previousRaw: string,
  nextRaw: string,
  previous = mcpCredentialResourceState(previousRaw),
  next = mcpCredentialResourceState(nextRaw),
): boolean {
  if (previous.kind === "resource" && next.kind === "resource") return previous.value !== next.value;
  if (previous.kind === "placeholder" && next.kind === "placeholder") return false;
  if (previous.kind === "invalid" || next.kind === "invalid") return previousRaw.trim() !== nextRaw.trim();
  return previous.kind !== next.kind;
}

export function mcpCredentialResourceState(value: string): { kind: "placeholder" | "invalid" | "resource"; value?: string } {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "https://") return { kind: "placeholder" };
  try {
    const parsed = new URL(trimmed);
    // Share the endpoint scheme/host rule; userinfo and fragments stay tolerated
    // here because legacy URLs may carry them (and changing userinfo is a move).
    if (mcpUrlTransportProblem(parsed) !== null) return { kind: "invalid" };
    parsed.hash = "";
    // Only the root slash is the same path; a non-root trailing slash can route elsewhere.
    if (parsed.pathname === "/") parsed.pathname = "";
    // The same host policy spelling as every other check: a trailing dot and an
    // IPv4-mapped IPv6 literal are the same host, so they cannot look like a move.
    const host = canonicalHost(parsed.hostname);
    // Userinfo is a credential (the validator rejects it, legacy URLs may carry it):
    // keep it in the identity so changing it is a move, as the old parsed string was.
    const userinfo = parsed.username || parsed.password ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@` : "";
    const authority = `${userinfo}${host.includes(":") ? `[${host}]` : host}${parsed.port ? `:${parsed.port}` : ""}`;
    return { kind: "resource", value: `${parsed.protocol}//${authority}${parsed.pathname}${parsed.search}` };
  } catch {
    return { kind: "invalid" };
  }
}


/** A URL path without its trailing slash, for building OAuth well-known metadata URLs. */
export function mcpUrlBasePath(url: URL): string {
  return url.pathname.replace(/\/$/, "");
}

/** The OAuth resource indicator for one MCP server URL: query/hash and root trailing slash removed. */
export function mcpResourceUri(input: string): string {
  const url = normalizeHttpsUrl(input);
  url.hash = "";
  url.search = "";
  if (url.pathname === "/") url.pathname = "";
  return url.toString().replace(/\/$/, "");
}
