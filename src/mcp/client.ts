import type { WebFetcher, WebHttpResponse } from "../tools/web-fetch";
import type { McpServerSettings } from "./settings";
import { parseWwwAuthenticate, refreshMcpOAuthToken, shouldRefreshMcpOAuthToken } from "./oauth";
import { DEFAULT_MCP_HTTP_TIMEOUT_MS, fetchWithMcpTimeout } from "./http";
import { probeProtectedResourceMetadataUrl } from "./oauth/discovery";
import { assertValidHttpHeaderName, assertValidHttpHeaderValue } from "./http-headers";
import { isPrivateNetworkHost, mcpUrlProblem } from "../utils/host-policy";
import { withAbortSignal } from "../utils/async";
import {
  McpJsonRpcError,
  McpSseResponseIncompleteError,
  parseJsonRpcErrorBody,
  parseJsonRpcResponse,
  parseTools,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpToolDefinition,
} from "./jsonrpc";
import { McpError } from "./errors";
import {
  backoffDelayMs,
  classifyError,
  classifyHttpResponse,
  sleepWithAbort,
} from "../agent/error-classifier";

export type { McpToolDefinition } from "./jsonrpc";

const MCP_PROTOCOL_VERSION = "2025-11-25";
const MCP_PROTOCOL_VERSION_FALLBACKS = ["2025-06-18", "2024-11-05"] as const;
const MCP_MAX_SSE_RESUME_ATTEMPTS = 3;
const JSON_RPC = "2.0";
const ACCEPT = "application/json, text/event-stream";
const MAX_SESSION_ID_LENGTH = 1024;

/** Resource metadata a server names in its challenge must be https and not on a private network. */
function isValidOAuthResourceUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !isPrivateNetworkHost(parsed.hostname);
  } catch {
    return false;
  }
}

interface McpInitializeResult {
  protocolVersion?: string;
  serverInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
}

export interface McpCallToolResult {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpHttpClientOptions {
  server: McpServerSettings;
  fetcher: WebFetcher;
  onServerChanged?: (server: McpServerSettings) => void | Promise<void>;
  requestTimeoutMs?: number;
}

class McpSessionTerminatedError extends Error {}

class McpOAuthUnauthorizedError extends Error {
  constructor(readonly challenge: string) {
    super("MCP OAuth token was rejected.");
  }
}

class McpOAuthForbiddenError extends Error {
  constructor(readonly challenge: string) {
    super("MCP OAuth token was forbidden.");
  }
}

export class McpOAuthRequiredError extends Error {
  constructor(
    readonly challenge: string,
    readonly resourceUrl: string,
  ) {
    super("MCP server requires OAuth authentication.");
  }
}

/**
 * Lifecycle of the client's MCP session with its server.
 *
 *   uninitialized ──initialize()──▶ handshaking ──initialize + notify ok──▶ ready
 *   handshaking ──any failure──▶ uninitialized   (retry with the next version)
 *   ready ──session terminated / OAuth token refreshed──▶ uninitialized
 *
 * Leaving `ready` always drops the server-issued session id with it, so a new
 * handshake never replays a dead session.
 */
export type McpSessionPhase = "uninitialized" | "handshaking" | "ready";

export class McpHttpClient {
  private readonly server: McpServerSettings;
  private readonly fetcher: WebFetcher;
  private readonly onServerChanged?: (server: McpServerSettings) => void | Promise<void>;
  private readonly requestTimeoutMs: number;
  private nextId = 1;
  private protocolVersion = MCP_PROTOCOL_VERSION;
  private sessionId: string | undefined;
  private phaseValue: McpSessionPhase = "uninitialized";
  /** The handshake in flight, shared by concurrent calls on one client. */
  private initializing: Promise<void> | null = null;

  constructor(options: McpHttpClientOptions) {
    this.server = options.server;
    this.fetcher = options.fetcher;
    this.onServerChanged = options.onServerChanged;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_MCP_HTTP_TIMEOUT_MS;
  }

  get phase(): McpSessionPhase {
    return this.phaseValue;
  }

  async initialize(signal?: AbortSignal): Promise<McpInitializeResult> {
    let lastProtocolError: unknown;
    for (const protocolVersion of [MCP_PROTOCOL_VERSION, ...MCP_PROTOCOL_VERSION_FALLBACKS]) {
      this.protocolVersion = protocolVersion;
      this.phaseValue = "handshaking";
      try {
        const result = await this.request<McpInitializeResult>(
          "initialize",
          {
            protocolVersion,
            capabilities: {},
            clientInfo: {
              name: "obsidian-agentic-chat",
              title: "Agentic Chat",
              version: "0.0.0",
            },
          },
          signal,
        );
        if (typeof result.protocolVersion === "string" && result.protocolVersion.trim()) {
          this.protocolVersion = result.protocolVersion.trim();
        }
        await this.notify("notifications/initialized", undefined, signal);
        // Only a completed handshake makes the client ready. A failed notify
        // leaves it uninitialized so the next request retries the handshake.
        this.phaseValue = "ready";
        return result;
      } catch (error) {
        // Any failed handshake leaves the client unready. Clear the
        // server-issued session too: the next attempt must not replay a dead
        // session id after the notification failed.
        this.resetSession();
        if (!isProtocolVersionRejection(error)) throw error;
        lastProtocolError = error;
      }
    }
    throw lastProtocolError instanceof Error ? lastProtocolError : new Error("MCP initialize failed.");
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDefinition[]> {
    await this.ensureInitialized(signal);
    const tools: McpToolDefinition[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = await this.request<{ tools?: unknown[]; nextCursor?: string }>(
        "tools/list",
        cursor ? { cursor } : undefined,
        signal,
      );
      tools.push(...parseTools(result.tools));
      if (cursor && cursor === result.nextCursor) throw new Error(`MCP ${this.server.name} tools/list repeats its cursor.`);
      cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallToolResult> {
    await this.ensureInitialized(signal);
    return this.request<McpCallToolResult>("tools/call", { name, arguments: args }, signal);
  }

  private async ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.phaseValue === "ready") return;
    // One client now serves every call to a server, so parallel tool calls
    // must share one handshake instead of racing on the session id.
    this.initializing ??= this.initialize(signal)
      .then(() => undefined)
      .finally(() => {
        this.initializing = null;
      });
    await this.initializing;
  }

  /** Leave the session: the next call must handshake again, without the old session id. */
  private resetSession(): void {
    this.sessionId = undefined;
    this.phaseValue = "uninitialized";
  }

  private async request<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.requestOnce(method, params, signal, true);
  }

  private async requestOnce<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    retryOnTerminatedSession: boolean,
  ): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    try {
      const response = await this.post({ jsonrpc: JSON_RPC, id, method, params }, signal);
      if (method === "tools/call") retryOnTerminatedSession = false; // accepted, maybe running: never sent again (a 401/404 on the POST is before this)
      const parsed = await this.parseOrResumeResponse<T>(response, id, signal);
      if ("error" in parsed) {
        const message = `MCP ${this.server.name} ${method} failed: ${parsed.error.message ?? "JSON-RPC error"}` + (response.status >= 400 ? ` (HTTP ${response.status})` : ""); // diagnostics read the status
        throw new McpJsonRpcError(method, parsed.error.code, parsed.error.data, message);
      }
      return parsed.result;
    } catch (error) {
      if (!retryOnTerminatedSession) throw error;
      return this.retryAfterTransportFailure<T>(method, params, signal, error);
    }
  }

  private async retryAfterTransportFailure<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    error: unknown,
  ): Promise<T> {
    if (error instanceof McpOAuthUnauthorizedError) {
      const refreshed = await this.refreshOAuthAfterUnauthorized(signal);
      if (!refreshed) throw new McpError("auth", this.oauthAuthenticationMessage(error.challenge), { cause: error });
      return this.reinitializeAndRetry<T>(method, params, signal);
    }
    if (error instanceof McpOAuthForbiddenError) {
      const refreshed = await this.refreshOAuthForRequiredScope(error.challenge, signal);
      if (!refreshed) throw new McpError("auth", this.oauthForbiddenMessage(error.challenge), { cause: error });
      return this.reinitializeAndRetry<T>(method, params, signal);
    }
    if (method !== "initialize" && error instanceof McpSessionTerminatedError) {
      this.resetSession();
      await this.initialize(signal);
      return this.requestOnce<T>(method, params, signal, false);
    }
    throw error;
  }

  private async reinitializeAndRetry<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (method !== "initialize") await this.initialize(signal);
    return this.requestOnce<T>(method, params, signal, false);
  }

  private async parseOrResumeResponse<T>(
    response: WebHttpResponse,
    id: number,
    signal: AbortSignal | undefined,
  ): Promise<JsonRpcResponse<T>> {
    let current = response;
    let lastEventId: string | undefined;
    for (let attempt = 0; attempt <= MCP_MAX_SSE_RESUME_ATTEMPTS; attempt += 1) {
      if (current.status === 202) {
        current = await this.getSseAfter(lastEventId, signal);
        continue;
      }
      try {
        return parseJsonRpcResponse<T>(current, id);
      } catch (error) {
        if (!(error instanceof McpSseResponseIncompleteError) || !error.lastEventId) throw error;
        lastEventId = error.lastEventId;
        current = await this.getSseAfter(lastEventId, signal);
      }
    }
    throw new Error(`MCP ${this.server.name} SSE response did not deliver JSON-RPC id ${id}.`);
  }

  private async notify(
    method: string,
    params: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const response = await this.post({ jsonrpc: JSON_RPC, method, params }, signal);
      if (response.status < 200 || response.status >= 300) throw new Error(`MCP ${this.server.name} request failed (HTTP ${response.status}).`);
    } catch (error) {
      if (error instanceof McpOAuthUnauthorizedError) {
        throw new McpError("auth", this.oauthAuthenticationMessage(error.challenge), { cause: error });
      }
      throw error;
    }
  }

  private async post(body: JsonRpcRequest, signal?: AbortSignal): Promise<WebHttpResponse> {
    if (signal?.aborted) throw new Error("Aborted.");
    return this.fetchWithRetry(
      async () => {
        const url = normalizeMcpUrl(this.server.url);
        return fetchWithMcpTimeout(
          this.fetcher,
          {
            url,
            method: "POST",
            headers: await this.headers(signal),
            body: JSON.stringify(body),
          },
          `${this.server.name} ${body.method}`,
          signal,
          this.requestTimeoutMs,
        );
      },
      signal,
      (response) => `MCP ${this.server.name} request failed: ${response.text || "network error"}.`,
      (response) => {
        const auth = response.headers["www-authenticate"];
        const hint = auth ? ` (${auth})` : "";
        return `MCP ${this.server.name} request failed (HTTP ${response.status})${hint}.`;
      },
      body.method === "tools/call" ? 0 : 2, // Never auto-retry tools/call: it may already have run under this one approval.
    );
  }

  private async getSseAfter(lastEventId: string | undefined, signal?: AbortSignal): Promise<WebHttpResponse> {
    if (signal?.aborted) throw new Error("Aborted.");
    return this.fetchWithRetry(
      async () => {
        const headers = await this.headers(signal);
        headers.Accept = "text/event-stream";
        if (lastEventId) headers["Last-Event-ID"] = lastEventId;
        return fetchWithMcpTimeout(
          this.fetcher,
          {
            url: normalizeMcpUrl(this.server.url),
            method: "GET",
            headers,
          },
          lastEventId ? `${this.server.name} SSE resume` : `${this.server.name} SSE stream`,
          signal,
          this.requestTimeoutMs,
        );
      },
      signal,
      (response) => `MCP ${this.server.name} SSE resume failed: ${response.text || "network error"}.`,
      (response) => `MCP ${this.server.name} SSE resume failed (HTTP ${response.status}).`,
    );
  }

  private async fetchWithRetry(
    doFetch: () => Promise<WebHttpResponse>, signal: AbortSignal | undefined,
    statusZeroMessage: (response: WebHttpResponse) => string, httpErrorMessage: (response: WebHttpResponse) => string, maxRetries = 2,
  ): Promise<WebHttpResponse> {
    let attempt = 0;
    while (true) {
      let response: WebHttpResponse;
      try {
        response = await doFetch();
      } catch (error) {
        await this.retryFetchAfterError(error, signal, attempt, maxRetries);
        attempt += 1;
        continue;
      }
      const retried = await this.handleFetchResponse(
        response,
        signal,
        attempt,
        maxRetries,
        statusZeroMessage,
        httpErrorMessage,
      );
      if (!retried) return response;
      attempt += 1;
    }
  }

  /** Handles one fetched response; returns true when the request was retried. */
  private async handleFetchResponse(
    response: WebHttpResponse,
    signal: AbortSignal | undefined,
    attempt: number,
    maxRetries: number,
    statusZeroMessage: (response: WebHttpResponse) => string,
    httpErrorMessage: (response: WebHttpResponse) => string,
  ): Promise<boolean> {
    if (response.status === 0) {
      await this.retryStatusZero(response, signal, attempt, maxRetries, statusZeroMessage);
      return true;
    }
    if (response.status >= 200 && response.status < 300) {
      this.rememberSessionId(response);
      return false;
    }
    return this.handleHttpFailure(response, signal, attempt, maxRetries, httpErrorMessage);
  }

  private async retryFetchAfterError(
    error: unknown,
    signal: AbortSignal | undefined,
    attempt: number,
    maxRetries: number,
  ): Promise<void> {
    const classified = classifyError(error);
    if (!classified.retryable || attempt >= maxRetries || signal?.aborted) throw error;
    await sleepWithAbort(backoffDelayMs(attempt, classified.retryAfterMs), signal);
    if (signal?.aborted) throw new Error("Aborted.", { cause: error });
  }

  private async retryStatusZero(
    response: WebHttpResponse,
    signal: AbortSignal | undefined,
    attempt: number,
    maxRetries: number,
    statusZeroMessage: (response: WebHttpResponse) => string,
  ): Promise<void> {
    const classified = classifyHttpResponse(0, response.headers, response.text);
    if (!classified.retryable || attempt >= maxRetries) throw new Error(statusZeroMessage(response));
    await sleepWithAbort(backoffDelayMs(attempt, classified.retryAfterMs), signal);
    if (signal?.aborted) throw new Error("Aborted.");
  }

  private async handleHttpFailure(
    response: WebHttpResponse,
    signal: AbortSignal | undefined,
    attempt: number,
    maxRetries: number,
    httpErrorMessage: (response: WebHttpResponse) => string,
  ): Promise<boolean> {
    await this.throwForAuthChallenge(response, signal);
    const classified = classifyHttpResponse(response.status, response.headers, response.text);
    if (!classified.retryable || attempt >= maxRetries) {
      // An HTTP-error JSON-RPC body is data for the caller, not a generic
      // failure: return it so the caller surfaces it as McpJsonRpcError.
      if (parseJsonRpcErrorBody(response.text)) return false;
      throw new Error(httpErrorMessage(response));
    }
    await sleepWithAbort(backoffDelayMs(attempt, classified.retryAfterMs), signal);
    if (signal?.aborted) throw new Error("Aborted.");
    return true;
  }

  private async throwForAuthChallenge(response: WebHttpResponse, signal?: AbortSignal): Promise<void> {
    const auth = response.headers["www-authenticate"];
    if (response.status === 404 && this.sessionId) throw new McpSessionTerminatedError(`MCP ${this.server.name} session expired.`);
    if (response.status === 401 && this.server.authType === "oauth") throw new McpOAuthUnauthorizedError(auth ?? "");
    if (response.status === 403 && this.server.authType === "oauth") throw new McpOAuthForbiddenError(auth ?? "");
    // Auto-detect OAuth requirement when server advertises resource_metadata but authType is none/bearer/header.
    // Do not auto-start flow; just set pending challenge and throw a specific error so the UI can show a banner + Switch CTA.
    if (response.status !== 401) return;
    if (auth && /resource_metadata/i.test(auth)) {
      await this.markOAuthResourceChallenge(auth);
      return;
    }
    // A 401 with no challenge header: the server may still use OAuth and publish
    // its metadata at the well-known URL. Only a server with no credentials set is
    // probed; a wrong bearer token or header is a plain auth failure (U7 #11).
    if (this.server.authType !== "none") return;
    const wellKnown = await probeProtectedResourceMetadataUrl(this.server, this.fetcher, this.requestTimeoutMs, signal);
    if (wellKnown) await this.markOAuthResourceChallenge(`Bearer resource_metadata="${wellKnown}"`);
  }

  private async markOAuthResourceChallenge(auth: string): Promise<void> {
    const parsed = parseWwwAuthenticate(auth);
    const resourceUrl = parsed.resource_metadata ?? parsed.resourceMetadata ?? "";
    if (!resourceUrl || !isValidOAuthResourceUrl(resourceUrl)) return;
    this.server.pendingOAuthChallenge = auth;
    this.server.pendingOAuthResourceUrl = resourceUrl;
    // Persist pending for plugin servers so banner survives redraw (ephemeral copy would be lost)
    try {
      await this.onServerChanged?.(this.server);
    } catch {
      // ignore persist errors, still throw OAuth required
    }
    throw new McpOAuthRequiredError(auth, resourceUrl);
  }

  private rememberSessionId(response: WebHttpResponse): void {
    const sessionId = sanitizeMcpSessionId(response.headers["mcp-session-id"]);
    if (sessionId) this.sessionId = sessionId;
  }

  private async headers(signal?: AbortSignal): Promise<Record<string, string>> {
    // Client-generated HTTP/MCP/auth headers take precedence per the Agent
    // Plugins spec, so a plugin-declared header that collides with one of
    // those names (case-insensitively) is dropped instead of being sent
    // alongside its differently-cased twin. Framing and connection headers are
    // never forwarded from plugin/server config. (Cookie is deliberately
    // allowed: cookie-based auth on MCP gateways is a real pattern.)
    const clientManaged = new Set([
      "accept",
      "content-type",
      "mcp-protocol-version",
      "mcp-session-id",
      "authorization",
      "host",
      "content-length",
      "content-encoding",
      "transfer-encoding",
      "connection",
      "keep-alive",
      "upgrade",
      "trailer",
      "te",
      "proxy-authenticate",
      "proxy-authorization",
    ]);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.server.headers)) {
      if (!clientManaged.has(name.toLowerCase())) headers[name] = value;
    }
    headers.Accept = ACCEPT;
    headers["Content-Type"] = "application/json";
    headers["MCP-Protocol-Version"] = this.protocolVersion;
    if (this.sessionId) headers["MCP-Session-Id"] = this.sessionId;
    await this.applyAuthHeaders(headers, signal);
    return headers;
  }

  private async applyAuthHeaders(headers: Record<string, string>, signal?: AbortSignal): Promise<void> {
    if (this.server.authType === "header" && this.server.authHeaderName && this.server.authHeaderValue) {
      headers[assertValidHttpHeaderName(this.server.authHeaderName)] = assertValidHttpHeaderValue(
        this.server.authHeaderValue,
      );
    }
    if (this.server.authType === "bearer" && this.server.authHeaderValue) {
      headers.Authorization = assertValidHttpHeaderValue(bearerAuthorizationHeader(this.server.authHeaderValue));
    }
    if (this.server.authType === "oauth") {
      if (shouldRefreshMcpOAuthToken(this.server)) await this.runOAuthRefresh("proactive", signal);
      if (this.server.oauth.accessToken) {
        headers.Authorization = assertValidHttpHeaderValue(`Bearer ${this.server.oauth.accessToken}`);
      }
    }
  }

  /** One shared refresh saved even when the caller stops (A11-M8): never pass
   * the caller's signal into the token request. A proactive refresh keeps the
   * session id; only a rejected request resets it. */
  private async runOAuthRefresh(kind: "proactive" | "unauthorized" | "scope", signal: AbortSignal | undefined, requestedScope?: string): Promise<boolean> {
    const before = oauthTokenStateKey(this.server);
    const refresh = refreshMcpOAuthToken(this.server, this.fetcher, undefined, Date.now, this.requestTimeoutMs, requestedScope);
    const shared = refresh.then(async (refreshed) => {
      if (kind === "proactive") {
        if (refreshed || before !== oauthTokenStateKey(this.server)) await this.onServerChanged?.(this.server);
        return refreshed;
      }
      if (!refreshed) return false;
      this.resetSession();
      await this.onServerChanged?.(this.server);
      return true;
    });
    void shared.catch(() => undefined); // an aborted caller still leaves the chain running
    return withAbortSignal(shared, signal);
  }

  private async refreshOAuthAfterUnauthorized(signal?: AbortSignal): Promise<boolean> {
    if (this.server.authType !== "oauth") return false;
    return this.runOAuthRefresh("unauthorized", signal);
  }

  private async refreshOAuthForRequiredScope(challenge: string, signal?: AbortSignal): Promise<boolean> {
    if (this.server.authType !== "oauth") return false;
    const params = challenge ? parseWwwAuthenticate(challenge) : {};
    const requiredScope = params.scope?.trim();
    if (!requiredScope || !/insufficient_scope/i.test(params.error ?? "")) return false;
    return this.runOAuthRefresh("scope", signal, requiredScope);
  }

  private oauthAuthenticationMessage(challenge: string): string {
    const params = challenge ? parseWwwAuthenticate(challenge) : {};
    const detail = params.error_description || params.error;
    return (
      `MCP ${this.server.name} requires OAuth authentication.` +
      (detail ? ` ${detail}.` : "") +
      " Open Agentic Chat settings, authenticate the MCP server, and retry."
    );
  }

  private oauthForbiddenMessage(challenge: string): string {
    const params = challenge ? parseWwwAuthenticate(challenge) : {};
    const scope = params.scope ? ` Required OAuth scopes: ${params.scope}.` : "";
    const detail = params.error_description || params.error;
    return (
      `MCP ${this.server.name} refused the OAuth token (HTTP 403).` +
      (detail ? ` ${detail}.` : "") +
      scope +
      " Re-authenticate the MCP server."
    );
  }
}

function bearerAuthorizationHeader(value: string): string {
  const trimmed = value.trim();
  return /^Bearer\s+/i.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

/**
 * A server-controlled `mcp-session-id` is replayed verbatim into later
 * requests, so it must not carry line breaks/null bytes (header injection)
 * or unbounded length. Invalid values are ignored rather than replayed.
 */
function sanitizeMcpSessionId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/[\r\n\0]/.test(value)) return undefined;
  if (value.length > MAX_SESSION_ID_LENGTH) return undefined;
  return value;
}

function oauthTokenStateKey(server: McpServerSettings): string {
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

function isProtocolVersionRejection(error: unknown): boolean {
  if (!(error instanceof McpJsonRpcError) || error.method !== "initialize") return false;
  const message = error.message.toLowerCase();
  if (error.code === -32602 && /protocol|version/.test(message)) return true;
  return /protocol\s*version|unsupported.*version|unsupported.*protocol/.test(message);
}

