/** URL identity for MCP servers: one rule for "the same server", used by the settings edit, the reconcile, and the runtime resolve. */
import { canonicalHost, isLoopbackHost } from "../utils/host-policy";

export function mcpCredentialResourceChanged(
  previousUrl: string,
  nextUrl: string,
  options: { placeholderIsChange?: boolean } = {},
): boolean {
  const previous = mcpCredentialResourceState(previousUrl);
  const next = mcpCredentialResourceState(nextUrl);
  // The settings editor keeps auth while the user finishes typing ("https://");
  // a persisted state must not adopt an old Allow onto a real endpoint.
  if (previous.kind === "placeholder" && next.kind === "resource") return options.placeholderIsChange === true;
  if (previous.kind === "resource" && next.kind === "resource") return previous.value !== next.value;
  return previous.kind !== next.kind;
}

export function mcpCredentialResourceState(value: string): { kind: "placeholder" | "invalid" | "resource"; value?: string } {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "https://") return { kind: "placeholder" };
  try {
    const parsed = new URL(trimmed);
    // Plain http is a supported endpoint on loopback only (mcpUrlProblem enforces it);
    // it is a real resource, so a move between loopback servers clears the old state.
    const loopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
    if (parsed.protocol !== "https:" && !loopbackHttp) return { kind: "invalid" };
    parsed.hash = "";
    // A trailing slash on the path is formatting; the query is part of the identity.
    if (parsed.pathname === "/") parsed.pathname = "";
    else if (parsed.pathname.endsWith("/")) parsed.pathname = parsed.pathname.slice(0, -1);
    // The same host policy spelling as every other check: a trailing dot and an
    // IPv4-mapped IPv6 literal are the same host, so they cannot look like a move.
    const host = canonicalHost(parsed.hostname);
    const authority = `${host.includes(":") ? `[${host}]` : host}${parsed.port ? `:${parsed.port}` : ""}`;
    return { kind: "resource", value: `${parsed.protocol}//${authority}${parsed.pathname}${parsed.search}` };
  } catch {
    return { kind: "invalid" };
  }
}
