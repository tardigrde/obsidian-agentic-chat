/** URL identity for MCP servers: one rule for "the same server", used by the settings edit, the reconcile, and the runtime resolve. */
import { canonicalHost, isLoopbackHost } from "../utils/host-policy";

/** The settings editor keeps auth while the user finishes typing ("https://"). */
export function mcpCredentialResourceChanged(previousUrl: string, nextUrl: string): boolean {
  const previous = mcpCredentialResourceState(previousUrl);
  const next = mcpCredentialResourceState(nextUrl);
  if (previous.kind === "placeholder" && next.kind === "resource") return false;
  return resourceStatesChanged(previous, next);
}

/** For a persisted lastUrl: a half-typed placeholder is another endpoint, so it is a move. */
export function mcpPersistedResourceChanged(previousUrl: string, nextUrl: string): boolean {
  return resourceStatesChanged(mcpCredentialResourceState(previousUrl), mcpCredentialResourceState(nextUrl));
}

function resourceStatesChanged(
  previous: ReturnType<typeof mcpCredentialResourceState>,
  next: ReturnType<typeof mcpCredentialResourceState>,
): boolean {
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
    // Userinfo is a credential (the validator rejects it, legacy URLs may carry it):
    // keep it in the identity so changing it is a move, as the old parsed string was.
    const userinfo = parsed.username || parsed.password ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@` : "";
    const authority = `${userinfo}${host.includes(":") ? `[${host}]` : host}${parsed.port ? `:${parsed.port}` : ""}`;
    return { kind: "resource", value: `${parsed.protocol}//${authority}${parsed.pathname}${parsed.search}` };
  } catch {
    return { kind: "invalid" };
  }
}
