import type { McpServerSettings } from "./settings";
import { McpJsonRpcError } from "./jsonrpc";
import { isPrivateNetworkHost, mcpUrlProblem } from "../utils/host-policy";

/** Resource metadata a server names in its challenge must be https and not on a private network. */
export function isValidOAuthResourceUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !isPrivateNetworkHost(parsed.hostname);
  } catch {
    return false;
  }
}

const MAX_SESSION_ID_LENGTH = 1024;

export function bearerAuthorizationHeader(value: string): string {
  const trimmed = value.trim();
  return /^Bearer\s+/i.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

/**
 * A server-controlled `mcp-session-id` is replayed verbatim into later
 * requests, so it must not carry line breaks/null bytes (header injection)
 * or unbounded length. Invalid values are ignored rather than replayed.
 */
export function sanitizeMcpSessionId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/[\r\n\0]/.test(value)) return undefined;
  if (value.length > MAX_SESSION_ID_LENGTH) return undefined;
  return value;
}

export function oauthTokenStateKey(server: McpServerSettings): string {
  const { accessToken, refreshToken, expiresAt, scope } = server.oauth;
  return JSON.stringify({ accessToken, refreshToken, expiresAt, scope });
}

export function normalizeMcpUrl(input: string): string {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new Error(`Invalid MCP server URL: ${input}`);
  }
  // Shared MCP endpoint policy: https for routable hosts, http only for
  // loopback, never non-routable (cloud-metadata/link-local) targets.
  const problem = mcpUrlProblem(input.trim());
  if (problem) throw new Error(`MCP server URL rejected: ${problem} (${input})`);
  return parsed.toString();
}

export function isProtocolVersionRejection(error: unknown): boolean {
  if (!(error instanceof McpJsonRpcError) || error.method !== "initialize") return false;
  const message = error.message.toLowerCase();
  if (error.code === -32602 && /protocol|version/.test(message)) return true;
  return /protocol\s*version|unsupported.*version|unsupported.*protocol/.test(message);
}

export class McpOAuthRequiredError extends Error {
  constructor(
    readonly challenge: string,
    readonly resourceUrl: string,
  ) {
    super("MCP server requires OAuth authentication.");
  }
}

export class McpOAuthUnauthorizedError extends Error {
  constructor(readonly challenge: string) {
    super("MCP OAuth token was rejected.");
  }
}

export class McpOAuthForbiddenError extends Error {
  constructor(readonly challenge: string) {
    super("MCP OAuth token was forbidden.");
  }
}

export class McpSessionTerminatedError extends Error {}
