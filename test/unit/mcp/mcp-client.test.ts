import { describe, expect, it } from "vitest";
import { rejectsWithFakeClock, withFakeClock } from "../../support/fake-clock";
import { McpHttpClient, normalizeMcpUrl } from "../../../src/mcp/client";
import { createMcpServerSettings, type McpServerSettings } from "../../../src/mcp/settings";
import { isLoopbackHost, isPrivateNetworkHost, mcpUrlProblem } from "../../../src/utils/host-policy";
import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../../../src/tools/web-fetch";

function response(result: unknown, headers: Record<string, string> = {}): WebHttpResponse {
  return {
    status: 200,
    text: JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
    headers,
  };
}

function jsonRpc(id: number, result: unknown, headers: Record<string, string> = {}): WebHttpResponse {
  return {
    status: 200,
    text: JSON.stringify({ jsonrpc: "2.0", id, result }),
    headers,
  };
}

function jsonRpcError(id: number, code: number, message: string): WebHttpResponse {
  return {
    status: 200,
    text: JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }),
    headers: {},
  };
}

function queuedFetcher(
  responses: WebHttpResponse[],
  onRequest?: (request: WebHttpRequest) => void,
): WebFetcher {
  return async (request) => {
    onRequest?.(request);
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return next;
  };
}

function server(overrides: Partial<McpServerSettings> = {}): McpServerSettings {
  return {
    ...createMcpServerSettings({
      id: "docs",
      name: "Docs MCP",
      url: "https://mcp.example.com/mcp",
      authType: "header",
      authHeaderName: "X-API-Key",
    }),
    authHeaderValue: "secret",
    ...overrides,
  };
}

function oauthServer(overrides: Partial<McpServerSettings> = {}): McpServerSettings {
  return createMcpServerSettings({
    id: "oauth_mcp",
    name: "OAuth MCP",
    url: "https://oauth-mcp.example.com/mcp",
    authType: "oauth",
    ...overrides,
  });
}

describe("McpHttpClient", () => {
  it("initializes, sends the initialized notification, and lists tools with session headers", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25", serverInfo: { name: "ctx" } }, { "mcp-session-id": "s1" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: {
              tools: [
                {
                  name: "resolve-library-id",
                  description: "Resolve a package.",
                  inputSchema: { type: "object", properties: { libraryName: { type: "string" } } },
                },
              ],
            },
          }),
          headers: {},
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: server(), fetcher });
    const tools = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual(["resolve-library-id"]);
    expect(requests).toHaveLength(3);
    expect(requests[0].url).toBe("https://mcp.example.com/mcp");
    expect(requests[0].headers).toMatchObject({
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2025-11-25",
      "X-API-Key": "secret",
    });
    expect(JSON.parse(requests[0].body ?? "{}")).toMatchObject({ method: "initialize" });
    expect(JSON.parse(requests[1].body ?? "{}")).toMatchObject({ method: "notifications/initialized" });
    expect(requests[2].headers).toMatchObject({ "MCP-Session-Id": "s1" });
    expect(JSON.parse(requests[2].body ?? "{}")).toMatchObject({ id: 2, method: "tools/list" });
  });

  it("does not mark the client initialized when the initialized notification fails", async () => {
    const requests: WebHttpRequest[] = [];
    let notifyAttempts = 0;
    const fetcher: WebFetcher = async (request) => {
      requests.push(request);
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") return jsonRpc(body.id ?? 0, { protocolVersion: "2025-11-25" });
      if (body.method === "notifications/initialized") {
        notifyAttempts += 1;
        if (notifyAttempts === 1) throw new Error("initialized notification failed");
        return { status: 202, text: "", headers: {} };
      }
      if (body.method === "tools/list") return jsonRpc(body.id ?? 0, { tools: [] });
      throw new Error(`unexpected method ${body.method}`);
    };

    const client = new McpHttpClient({ server: server(), fetcher });
    expect(client.phase).toBe("uninitialized");

    await expect(client.listTools()).rejects.toThrow("initialized notification failed");
    expect(client.phase).toBe("uninitialized");
    await expect(client.listTools()).resolves.toEqual([]);
    expect(client.phase).toBe("ready");
    expect(notifyAttempts).toBe(2);
    expect(requests.filter((request) => JSON.parse(request.body ?? "{}").method === "initialize")).toHaveLength(2);
  });

  it("calls a remote tool through tools/call", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: { content: [{ type: "text", text: "done" }] },
          }),
          headers: {},
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: server(), fetcher });
    const result = await client.callTool("resolve-library-id", { libraryName: "obsidian" });

    expect(result.content).toEqual([{ type: "text", text: "done" }]);
    expect(JSON.parse(requests[2].body ?? "{}")).toMatchObject({
      method: "tools/call",
      params: { name: "resolve-library-id", arguments: { libraryName: "obsidian" } },
    });
  });

  it("sends static bearer tokens without requiring a custom header name", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } }),
          headers: {},
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({
      server: server({ authType: "bearer", authHeaderName: "", authHeaderValue: "static-token" }),
      fetcher,
    });
    await client.listTools();

    expect(requests.map((request) => request.headers?.Authorization)).toEqual([
      "Bearer static-token",
      "Bearer static-token",
      "Bearer static-token",
    ]);
    expect(requests.some((request) => request.headers?.["X-API-Key"])).toBe(false);
  });

  it("does not send stale static credentials when auth is disabled", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } }),
          headers: {},
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({
      server: server({ authType: "none", authHeaderName: "X-API-Key", authHeaderValue: "stale-token" }),
      fetcher,
    });
    await client.listTools();

    expect(requests.some((request) => request.headers?.Authorization)).toBe(false);
    expect(requests.some((request) => request.headers?.["X-API-Key"])).toBe(false);
  });

  it("rejects invalid custom auth headers before sending a request", async () => {
    const requests: WebHttpRequest[] = [];
    const client = new McpHttpClient({
      server: server({ authHeaderName: "X-API-Key\r\nInjected", authHeaderValue: "secret" }),
      fetcher: queuedFetcher([], (request) => requests.push(request)),
    });

    await expect(client.listTools()).rejects.toThrow(/header names/i);
    expect(requests).toEqual([]);
  });

  it("rejects auth header values containing raw line breaks", async () => {
    const requests: WebHttpRequest[] = [];
    const client = new McpHttpClient({
      server: server({ authHeaderName: "X-API-Key", authHeaderValue: "secret\r\nInjected: yes" }),
      fetcher: queuedFetcher([], (request) => requests.push(request)),
    });

    await expect(client.listTools()).rejects.toThrow(/line breaks/i);
    expect(requests).toEqual([]);
  });

  it("parses CRLF-delimited SSE JSON-RPC responses", async () => {
    const fetcher = queuedFetcher([
      {
        status: 200,
        text: 'event: message\r\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25"}}\r\n\r\n',
        headers: { "content-type": "text/event-stream" },
      },
      { status: 202, text: "", headers: {} },
      {
        status: 200,
        text:
          'event: keepalive\r\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\r\n\r\n' +
          'event: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"get_time"}]}}\r\n\r\n',
        headers: { "content-type": "text/event-stream" },
      },
    ]);

    const client = new McpHttpClient({ server: server(), fetcher });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "get_time" }]);
  });

  it("fails the handshake when the initialized notification is refused", async () => {
    const methods: string[] = [];
    const fetcher: WebFetcher = async (request) => {
      const body = request.body ? (JSON.parse(request.body) as { id?: number; method?: string }) : {};
      methods.push(body.method ?? request.method ?? "");
      if (body.method === "initialize") return jsonRpc(body.id ?? 0, { protocolVersion: "2025-11-25" });
      if (body.method === "notifications/initialized") {
        return { status: 400, text: JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "no" } }), headers: {} };
      }
      return jsonRpc(body.id ?? 0, { tools: [] });
    };

    await expect(new McpHttpClient({ server: server(), fetcher }).listTools()).rejects.toThrow(/400|no/);
    expect(methods).not.toContain("tools/list");
  });

  it("keeps the HTTP status of a JSON-RPC error body, so it is still diagnosed", async () => {
    const fetcher = queuedFetcher([
      jsonRpc(1, { protocolVersion: "2025-11-25" }),
      { status: 202, text: "", headers: {} },
      { ...jsonRpcError(2, -32603, "Internal error"), status: 400 },
    ]);

    await expect(new McpHttpClient({ server: server(), fetcher }).listTools()).rejects.toThrow(/Internal error.*HTTP 400/);
  });

  it("keeps the JSON-RPC result after a plain-text SSE greeting line", async () => {
    const fetcher: WebFetcher = async (request) => {
      const body = request.body ? (JSON.parse(request.body) as { id?: number; method?: string }) : {};
      if (body.method === "initialize") return jsonRpc(body.id ?? 0, { protocolVersion: "2025-11-25" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") return { status: 202, text: "", headers: {} };
      if (request.method === "GET") {
        return {
          status: 200,
          text:
            "data: connected, welcome to the stream\n\n" +
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "done" }] } })}\n\n`,
          headers: { "content-type": "text/event-stream" },
        };
      }
      throw new Error(`unexpected ${body.method}`);
    };

    const client = new McpHttpClient({ server: server(), fetcher });
    await expect(client.callTool("create_record", {})).resolves.toMatchObject({ content: [{ type: "text", text: "done" }] });
  });

  it("refuses a tools/list cursor that repeats instead of returning a junk list", async () => {
    let id = 0;
    const fetcher: WebFetcher = async (request) => {
      const body = request.body ? (JSON.parse(request.body) as { id?: number; method?: string }) : {};
      if (body.method === "initialize") return jsonRpc(body.id ?? 0, { protocolVersion: "2025-11-25" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      id += 1;
      return jsonRpc(body.id ?? 0, { tools: [{ name: `tool_${id}` }], nextCursor: "again" });
    };

    await expect(new McpHttpClient({ server: server(), fetcher }).listTools()).rejects.toThrow(/cursor/i);
  });

  it("falls back to an older MCP protocol version when initialize rejects the current version", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        jsonRpcError(1, -32602, "Unsupported protocol version: 2025-11-25"),
        jsonRpc(2, { protocolVersion: "2025-06-18" }),
        { status: 202, text: "", headers: {} },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: server(), fetcher });

    await expect(client.initialize()).resolves.toMatchObject({ protocolVersion: "2025-06-18" });
    expect(JSON.parse(requests[0].body ?? "{}").params.protocolVersion).toBe("2025-11-25");
    expect(JSON.parse(requests[1].body ?? "{}").params.protocolVersion).toBe("2025-06-18");
    expect(requests[2].headers).toMatchObject({ "MCP-Protocol-Version": "2025-06-18" });
  });

  it("falls back to an older MCP protocol version when initialize is rejected with HTTP 400", async () => {
    const protocols: string[] = [];
    let inits = 0;
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string; params?: { protocolVersion?: string } };
      if (body.method === "initialize") {
        inits += 1;
        protocols.push(body.params?.protocolVersion ?? "");
        if (inits === 1) {
          return {
            status: 400,
            text: JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "Unsupported protocol version: 2025-11-25" } }),
            headers: { "content-type": "application/json" },
          };
        }
        return jsonRpc(body.id ?? 0, { protocolVersion: body.params?.protocolVersion });
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") return jsonRpc(body.id ?? 0, { tools: [{ name: "get_time" }] });
      throw new Error(`unexpected ${body.method}`);
    };

    const client = new McpHttpClient({ server: server(), fetcher });
    await expect(client.listTools()).resolves.toMatchObject([{ name: "get_time" }]);
    expect(protocols).toEqual(["2025-11-25", "2025-06-18"]);
  });

  it("falls back to an older protocol version when the HTTP 400 rejection is framed as SSE", async () => {
    const protocols: string[] = [];
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string; params?: { protocolVersion?: string } };
      if (body.method === "initialize") {
        protocols.push(body.params?.protocolVersion ?? "");
        if (protocols.length === 1) {
          const error = { jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "Unsupported protocol version: 2025-11-25" } };
          return { status: 400, text: `event: message\ndata: ${JSON.stringify(error)}\n\n`, headers: { "content-type": "text/event-stream" } };
        }
        return jsonRpc(body.id ?? 0, { protocolVersion: body.params?.protocolVersion });
      }
      return { status: 202, text: "", headers: {} };
    };

    await expect(new McpHttpClient({ server: server(), fetcher }).initialize()).resolves.toMatchObject({ protocolVersion: "2025-06-18" });
    expect(protocols).toEqual(["2025-11-25", "2025-06-18"]);
  });

  it("reads an SSE-framed rejection with no content type and no request id", async () => {
    let inits = 0;
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string; params?: { protocolVersion?: string } };
      if (body.method !== "initialize") return { status: 202, text: "", headers: {} };
      inits += 1;
      if (inits > 1) return jsonRpc(body.id ?? 0, { protocolVersion: body.params?.protocolVersion });
      const error = { jsonrpc: "2.0", id: null, error: { code: -32602, message: "Unsupported protocol version: 2025-11-25" } };
      return { status: 400, text: `event: message\ndata: ${JSON.stringify(error)}\n\n`, headers: {} };
    };

    await expect(new McpHttpClient({ server: server(), fetcher }).initialize()).resolves.toMatchObject({ protocolVersion: "2025-06-18" });
  });

  it("opens the standalone SSE stream when a request is accepted asynchronously", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" }),
        { status: 202, text: "", headers: {} },
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"async_tool"}]}}\n\n',
          headers: { "content-type": "text/event-stream" },
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: server(), fetcher });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "async_tool" }]);
    expect(requests[3]).toMatchObject({
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        "MCP-Session-Id": "s1",
      },
    });
    expect(requests[3].headers).not.toHaveProperty("Last-Event-ID");
  });

  it("resumes an incomplete SSE response with Last-Event-ID", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text:
            "id: stream-1\n" +
            "data:\n\n" +
            "event: message\n" +
            "id: stream-2\n" +
            'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
          headers: { "content-type": "text/event-stream" },
        },
        {
          status: 200,
          text:
            "event: message\n" +
            "id: stream-3\n" +
            'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"get_time"}]}}\n\n',
          headers: { "content-type": "text/event-stream" },
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: server(), fetcher });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "get_time" }]);
    expect(requests[3]).toMatchObject({
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        "Last-Event-ID": "stream-2",
        "MCP-Session-Id": "s1",
      },
    });
  });

  it("makes multiple Last-Event-ID resume attempts when SSE redelivery is incremental", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: 'event: message\nid: stream-1\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
          headers: { "content-type": "text/event-stream" },
        },
        {
          status: 200,
          text: 'event: message\nid: stream-2\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
          headers: { "content-type": "text/event-stream" },
        },
        {
          status: 200,
          text: 'event: message\nid: stream-3\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"get_time"}]}}\n\n',
          headers: { "content-type": "text/event-stream" },
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: server(), fetcher });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "get_time" }]);
    expect(requests[3].headers).toMatchObject({ "Last-Event-ID": "stream-1" });
    expect(requests[4].headers).toMatchObject({ "Last-Event-ID": "stream-2" });
  });

  it("rejects non-HTTPS endpoints before network access", async () => {
    const fetcher: WebFetcher = async () => {
      throw new Error("should not fetch");
    };
    const client = new McpHttpClient({
      server: server({ url: "http://mcp.example.com/mcp" }),
      fetcher,
    });

    await expect(client.listTools()).rejects.toThrow(/must use https/i);
    expect(() => normalizeMcpUrl("http://mcp.example.com/mcp")).toThrow(/must use https/i);
  });

  it("allows loopback http endpoints", async () => {
    const fetcher: WebFetcher = async () => {
      throw new Error("unexpected fetch");
    };
    const client = new McpHttpClient({
      server: server({ url: "http://127.0.0.1:3000/mcp" }),
      fetcher,
    });
    expect(normalizeMcpUrl("http://127.0.0.1:3000/mcp")).toBe("http://127.0.0.1:3000/mcp");
    expect(normalizeMcpUrl("http://localhost:3000/mcp")).toMatch(/^http:\/\/localhost:3000/);
    await expect(client.listTools()).rejects.toThrow(/unexpected fetch/);
  });

  it("treats a trailing-dot loopback host as loopback", () => {
    expect(isPrivateNetworkHost("localhost.")).toBe(true);
    expect(isPrivateNetworkHost("svc.localhost.")).toBe(true);
    expect(isLoopbackHost("localhost.")).toBe(true);
    expect(mcpUrlProblem("http://localhost.:37123/mcp")).toBeNull();
    expect(() => normalizeMcpUrl("http://localhost.:37123/mcp")).not.toThrow();
  });

  it("forwards declared auth headers but never framing or client-managed ones", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25", serverInfo: { name: "ctx" } }),
        { status: 202, text: "", headers: {} },
      ],
      (request) => requests.push(request),
    );
    const client = new McpHttpClient({
      server: server({
        headers: {
          "X-Tenant": "public",
          Cookie: "session=evil",
          "Transfer-Encoding": "chunked",
          "Content-Length": "0",
          Authorization: "Bearer attacker",
        },
      }),
      fetcher,
    });
    await client.initialize();
    const sent = requests[0]?.headers ?? {};
    // Legit per-server auth (cookie, X-Tenant) is forwarded.
    expect(sent["X-Tenant"]).toBe("public");
    expect(sent.Cookie).toBe("session=evil");
    // Framing / client-managed headers are never forwarded.
    expect(sent["Transfer-Encoding"]).toBeUndefined();
    expect(sent["Content-Length"]).toBeUndefined();
    expect(sent.Authorization).toBeUndefined();
    expect(sent["X-API-Key"]).toBe("secret");
  });

  it("does not replay a malicious mcp-session-id containing line breaks", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25", serverInfo: { name: "ctx" } }, { "mcp-session-id": "ok\r\nX-Evil: 1" }),
        { status: 202, text: "", headers: {} },
        response({ tools: [] }),
      ],
      (request) => requests.push(request),
    );
    const client = new McpHttpClient({ server: server(), fetcher });
    await client.listTools();
    const sessionIds = requests.map((request) => request.headers?.["MCP-Session-Id"]);
    expect(sessionIds.every((value) => value === undefined)).toBe(true);
  });

  it("sends OAuth bearer tokens for authenticated MCP servers", async () => {
    const requests: WebHttpRequest[] = [];
    const mcpServer = oauthServer();
    mcpServer.oauth.accessToken = "access-token";
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } }),
          headers: {},
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: mcpServer, fetcher });
    await client.listTools();

    expect(requests[0].headers).toMatchObject({ Authorization: "Bearer access-token" });
    expect(requests[1].headers).toMatchObject({ Authorization: "Bearer access-token" });
    expect(requests[2].headers).toMatchObject({ Authorization: "Bearer access-token" });
  });

  it("refreshes and retries once when an OAuth token is rejected at runtime", async () => {
    const requests: WebHttpRequest[] = [];
    let saved = 0;
    const mcpServer = oauthServer();
    mcpServer.oauth = {
      ...mcpServer.oauth,
      clientId: "client-1",
      accessToken: "old-access",
      refreshToken: "refresh-1",
      tokenEndpoint: "https://auth.example.com/token",
      expiresAt: 9_999_999_999_999,
    };
    const fetcher = queuedFetcher(
      [
        {
          status: 401,
          text: "",
          headers: { "www-authenticate": 'Bearer error="invalid_token", error_description="expired"' },
        },
        {
          status: 200,
          text: JSON.stringify({ access_token: "new-access", refresh_token: "refresh-2", expires_in: 3600 }),
          headers: {},
        },
        response({ protocolVersion: "2025-11-25" }, { "mcp-session-id": "s2" }),
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: JSON.stringify({ jsonrpc: "2.0", id: 3, result: { tools: [{ name: "search" }] } }),
          headers: {},
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({
      server: mcpServer,
      fetcher,
      onServerChanged: () => {
        saved += 1;
      },
    });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "search" }]);

    expect(saved).toBe(1);
    expect(mcpServer.oauth.accessToken).toBe("new-access");
    expect(mcpServer.oauth.refreshToken).toBe("refresh-2");
    const refreshBody = new URLSearchParams(requests[1].body ?? "");
    expect(requests[1].url).toBe("https://auth.example.com/token");
    expect(refreshBody.get("grant_type")).toBe("refresh_token");
    expect(refreshBody.get("refresh_token")).toBe("refresh-1");
    expect(refreshBody.get("resource")).toBe("https://oauth-mcp.example.com/mcp");
    expect(requests.map((request) => request.headers?.Authorization).filter(Boolean)).toEqual([
      "Bearer old-access",
      "Bearer new-access",
      "Bearer new-access",
      "Bearer new-access",
    ]);
    expect(requests.filter((request) => request.url === mcpServer.url).map((request) => {
      const body = JSON.parse(request.body ?? "{}") as { method?: string };
      return body.method;
    })).toEqual(["initialize", "initialize", "notifications/initialized", "tools/list"]);
  });

  it("refreshes near-expiry OAuth tokens before sending MCP requests and persists the new token", async () => {
    const requests: WebHttpRequest[] = [];
    let saved = 0;
    const mcpServer = oauthServer();
    mcpServer.oauth = {
      ...mcpServer.oauth,
      clientId: "client-1",
      accessToken: "old-access",
      refreshToken: "refresh-1",
      tokenEndpoint: "https://auth.example.com/token",
      expiresAt: Date.now() + 500,
      scope: "openid",
    };
    const fetcher = queuedFetcher(
      [
        {
          status: 200,
          text: JSON.stringify({
            access_token: "fresh-access",
            refresh_token: "refresh-2",
            expires_in: 3600,
            scope: "openid profile",
          }),
          headers: {},
        },
        response({ protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        jsonRpc(2, { tools: [{ name: "search" }] }),
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({
      server: mcpServer,
      fetcher,
      onServerChanged: () => {
        saved += 1;
      },
    });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "search" }]);

    const refreshBody = new URLSearchParams(requests[0].body ?? "");
    expect(requests[0].url).toBe("https://auth.example.com/token");
    expect(refreshBody.get("grant_type")).toBe("refresh_token");
    expect(refreshBody.get("refresh_token")).toBe("refresh-1");
    expect(mcpServer.oauth).toMatchObject({
      accessToken: "fresh-access",
      refreshToken: "refresh-2",
      scope: "openid profile",
    });
    expect(saved).toBe(1);
    expect(requests.slice(1).map((request) => request.headers?.Authorization)).toEqual([
      "Bearer fresh-access",
      "Bearer fresh-access",
      "Bearer fresh-access",
    ]);
  });

  it("persists token cleanup when proactive refresh discovers an invalid grant", async () => {
    const requests: WebHttpRequest[] = [];
    let saved = 0;
    const mcpServer = oauthServer();
    mcpServer.oauth = {
      ...mcpServer.oauth,
      clientId: "client-1",
      accessToken: "old-access",
      refreshToken: "bad-refresh",
      tokenEndpoint: "https://auth.example.com/token",
      expiresAt: Date.now() + 500,
      scope: "openid",
    };
    const fetcher = queuedFetcher(
      [
        { status: 400, text: JSON.stringify({ error: "invalid_grant" }), headers: {} },
        {
          status: 401,
          text: "",
          headers: {
            "www-authenticate":
              'Bearer error="invalid_request", error_description="Authorization header is required"',
          },
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({
      server: mcpServer,
      fetcher,
      onServerChanged: () => {
        saved += 1;
      },
    });

    await expect(client.listTools()).rejects.toThrow(/requires OAuth authentication/i);

    expect(saved).toBe(1);
    expect(mcpServer.oauth).toMatchObject({
      accessToken: "",
      refreshToken: "",
      expiresAt: 0,
      scope: "",
    });
    expect(requests[0].url).toBe("https://auth.example.com/token");
    expect(requests[1].headers).not.toHaveProperty("Authorization");
  });

  it("prompts for OAuth authentication when a 401 cannot be refreshed", async () => {
    const mcpServer = oauthServer();
    const fetcher = queuedFetcher([
      {
        status: 401,
        text: "",
        headers: {
          "www-authenticate":
            'Bearer error="invalid_request", error_description="Authorization header is required"',
        },
      },
    ]);

    const client = new McpHttpClient({ server: mcpServer, fetcher });

    await expect(client.listTools()).rejects.toThrow(
      /requires OAuth authentication.*Authorization header is required/i,
    );
  });

  it("includes advertised OAuth scopes when a token is forbidden", async () => {
    const mcpServer = oauthServer();
    mcpServer.oauth.accessToken = "access-token";
    const fetcher = queuedFetcher([
      {
        status: 403,
        text: "",
        headers: {
          "www-authenticate":
            'Bearer error="insufficient_scope", scope="openid profile email"',
        },
      },
    ]);

    const client = new McpHttpClient({ server: mcpServer, fetcher });

    await expect(client.listTools()).rejects.toThrow(
      /refused the OAuth token.*Required OAuth scopes: openid profile email/i,
    );
  });

  it("refreshes with required scopes and retries once when OAuth reports insufficient scope", async () => {
    const requests: WebHttpRequest[] = [];
    let saved = 0;
    const mcpServer = oauthServer();
    mcpServer.oauth = {
      ...mcpServer.oauth,
      clientId: "client-1",
      accessToken: "old-access",
      refreshToken: "refresh-1",
      tokenEndpoint: "https://auth.example.com/token",
      expiresAt: 9_999_999_999_999,
      scope: "openid profile",
    };
    const fetcher = queuedFetcher(
      [
        {
          status: 403,
          text: "",
          headers: {
            "www-authenticate": 'Bearer error="insufficient_scope", scope="openid profile email"',
          },
        },
        {
          status: 200,
          text: JSON.stringify({
            access_token: "new-access",
            refresh_token: "refresh-2",
            expires_in: 3600,
            scope: "openid profile email",
          }),
          headers: {},
        },
        jsonRpc(2, { protocolVersion: "2025-11-25" }, { "mcp-session-id": "s2" }),
        { status: 202, text: "", headers: {} },
        jsonRpc(3, { tools: [{ name: "scoped_search" }] }),
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({
      server: mcpServer,
      fetcher,
      onServerChanged: () => {
        saved += 1;
      },
    });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "scoped_search" }]);

    const refreshBody = new URLSearchParams(requests[1].body ?? "");
    expect(refreshBody.get("scope")).toBe("openid profile email");
    expect(mcpServer.oauth.scope).toBe("openid profile email");
    expect(saved).toBe(1);
    expect(requests.map((request) => request.headers?.Authorization).filter(Boolean)).toEqual([
      "Bearer old-access",
      "Bearer new-access",
      "Bearer new-access",
      "Bearer new-access",
    ]);
  });

  it("reopens a Streamable HTTP session once when the server terminates it", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" }),
        { status: 202, text: "", headers: {} },
        { status: 404, text: "session gone", headers: {} },
        {
          status: 200,
          text: JSON.stringify({ jsonrpc: "2.0", id: 3, result: { protocolVersion: "2025-11-25" } }),
          headers: { "mcp-session-id": "s2" },
        },
        { status: 202, text: "", headers: {} },
        {
          status: 200,
          text: JSON.stringify({ jsonrpc: "2.0", id: 4, result: { tools: [{ name: "get_time" }] } }),
          headers: {},
        },
      ],
      (request) => requests.push(request),
    );

    const client = new McpHttpClient({ server: server(), fetcher });
    await expect(client.listTools()).resolves.toMatchObject([{ name: "get_time" }]);
    expect(client.phase).toBe("ready");

    expect(requests.map((request) => JSON.parse(request.body ?? "{}").method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(requests[2].headers).toMatchObject({ "MCP-Session-Id": "s1" });
    expect(requests[5].headers).toMatchObject({ "MCP-Session-Id": "s2" });
  });

  it("keeps the session id across a proactive token refresh so a 404 still reopens the session", async () => {
    const requests: WebHttpRequest[] = [];
    const mcpServer = oauthServer();
    mcpServer.oauth = {
      ...mcpServer.oauth,
      clientId: "client-1",
      accessToken: "old-access",
      refreshToken: "refresh-1",
      tokenEndpoint: "https://auth.example.com/token",
      expiresAt: Date.now() + 3_600_000,
    };
    const fetcher = queuedFetcher(
      [
        response({ protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" }),
        { status: 202, text: "", headers: {} },
        jsonRpc(2, { tools: [{ name: "search" }] }),
        // Second listTools: the token is near expiry, so a proactive refresh runs
        // before the request. The server rejects the old session (404): it belonged
        // to the rotated token, and the client must reopen the session and retry.
        {
          status: 200,
          text: JSON.stringify({ access_token: "new-access", refresh_token: "refresh-2", expires_in: 3600 }),
          headers: {},
        },
        { status: 404, text: "session expired", headers: {} },
        response({ protocolVersion: "2025-11-25" }, { "mcp-session-id": "s2" }),
        { status: 202, text: "", headers: {} },
        jsonRpc(3, { tools: [{ name: "search" }, { name: "write" }] }),
      ],
      (request) => requests.push(request),
    );
    const client = new McpHttpClient({ server: mcpServer, fetcher });
    await expect(client.listTools()).resolves.toHaveLength(1);
    mcpServer.oauth.expiresAt = Date.now() + 500;
    await expect(client.listTools()).resolves.toHaveLength(2);
    const mcpMethods = requests
      .filter((request) => request.url === mcpServer.url)
      .map((request) => (JSON.parse(request.body ?? "{}") as { method?: string }).method);
    expect(mcpMethods).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/list",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(mcpServer.oauth.accessToken).toBe("new-access");
  });

  it("does not leave an unhandled rejection when a refresh fails after the caller aborted", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const mcpServer = oauthServer();
      mcpServer.oauth = {
        ...mcpServer.oauth,
        clientId: "client-1",
        accessToken: "old-access",
        refreshToken: "refresh-1",
        tokenEndpoint: "https://auth.example.com/token",
        expiresAt: Date.now() + 3_600_000,
      };
      const controller = new AbortController();
      controller.abort();
      const fetcher: WebFetcher = async () => {
        throw new Error("token endpoint down");
      };
      const client = new McpHttpClient({ server: mcpServer, fetcher });
      // A 401 arrives after Stop: the refresh starts with an aborted signal.
      const refresh = (client as unknown as {
        refreshOAuthAfterUnauthorized: (signal?: AbortSignal) => Promise<boolean>;
      }).refreshOAuthAfterUnauthorized(controller.signal);
      await expect(refresh).rejects.toThrow(/Aborted/);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("times out MCP HTTP requests with an actionable error", async () => {
    const fetcher: WebFetcher = async () => new Promise<WebHttpResponse>(() => undefined);
    const client = new McpHttpClient({ server: server(), fetcher, requestTimeoutMs: 1 });

    expect((await rejectsWithFakeClock(() => client.listTools())).message).toMatch(/timed out.*Docs MCP initialize/i);
  });

  it("does not replay tools/call after a client timeout", async () => {
    let toolsCallCount = 0;
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") return jsonRpc(body.id ?? 0, { protocolVersion: "2025-11-25" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") {
        toolsCallCount += 1;
        return new Promise<WebHttpResponse>(() => undefined);
      }
      throw new Error(`unexpected method ${body.method}`);
    };
    const client = new McpHttpClient({ server: server(), fetcher, requestTimeoutMs: 1_000 });

    const error = await rejectsWithFakeClock(() => client.callTool("send_message", { text: "hi" }));

    expect(error.message).toMatch(/timed out.*Docs MCP tools\/call/i);
    expect(toolsCallCount).toBe(1);
  });

  it("does not send tools/call again when the SSE resume finds the session ended", async () => {
    let toolsCallCount = 0;
    const fetcher: WebFetcher = async (request): Promise<WebHttpResponse> => {
      if (request.method === "GET") return { status: 404, text: "", headers: {} };
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") {
        return { ...jsonRpc(body.id ?? 0, { protocolVersion: "2025-11-25" }), headers: { "mcp-session-id": "s1" } };
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") toolsCallCount += 1;
      return { status: 202, text: "", headers: {} };
    };
    const client = new McpHttpClient({ server: server(), fetcher });

    await expect(client.callTool("send_message", { text: "hi" })).rejects.toThrow(/session expired|404/);
    expect(toolsCallCount).toBe(1);
  });

  it("retries transient 503 for MCP initialize and succeeds", async () => {
    let callCount = 0;
    const fetcher: WebFetcher = async () => {
      callCount += 1;
      if (callCount <= 2) return { status: 503, text: "Service Unavailable", headers: {} };
      if (callCount === 3) return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } }), headers: {} };
      if (callCount === 4) return { status: 202, text: "", headers: {} };
      return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "get_time" }] } }), headers: {} };
    };
    const client = new McpHttpClient({ server: server(), fetcher });
    const { value } = await withFakeClock(() => client.listTools());
    expect(value).toMatchObject([{ name: "get_time" }]);
    expect(callCount).toBe(5);
  });

  it("does not retry 401 for MCP and surfaces immediately", async () => {
    let callCount = 0;
    const fetcher: WebFetcher = async () => {
      callCount += 1;
      return { status: 401, text: "Unauthorized", headers: {} };
    };
    const client = new McpHttpClient({ server: server(), fetcher });
    await expect(client.listTools()).rejects.toThrow(/HTTP 401/);
    expect(callCount).toBe(1);
  });
});

describe("McpHttpClient OAuth resource challenge", () => {
  function challenge(resourceMetadata: string): WebHttpResponse {
    return {
      status: 401,
      text: "",
      headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadata}"` },
    };
  }

  it("records an https resource on a public host as a pending OAuth challenge", async () => {
    const target = server();
    const client = new McpHttpClient({ server: target, fetcher: queuedFetcher([challenge("https://auth.example.com/.well-known/oauth-protected-resource")]) });

    await expect(client.listTools()).rejects.toThrow();
    expect(target.pendingOAuthResourceUrl).toBe("https://auth.example.com/.well-known/oauth-protected-resource");
  });

  it("records a capitalised Resource_Metadata challenge as a pending OAuth challenge", async () => {
    const target = server();
    const fetcher: WebFetcher = async () => ({
      status: 401,
      text: "",
      headers: {
        "www-authenticate": 'Bearer Resource_Metadata="https://auth.example.com/.well-known/oauth-protected-resource", Scope="openid"',
      },
    });

    const client = new McpHttpClient({ server: target, fetcher });
    await expect(client.listTools()).rejects.toThrow(/OAuth/i);
    expect(target.pendingOAuthResourceUrl).toBe("https://auth.example.com/.well-known/oauth-protected-resource");
  });

  it.each([
    "https://[::1]/.well-known/oauth-protected-resource",
    "https://127.0.0.2/.well-known/oauth-protected-resource",
    "https://[::ffff:127.0.0.1]/.well-known/oauth-protected-resource",
    "https://[::ffff:169.254.169.254]/.well-known/oauth-protected-resource",
    "https://[fd00::1]/.well-known/oauth-protected-resource",
    "https://[fe80::1]/.well-known/oauth-protected-resource",
    "https://metadata.localhost/.well-known/oauth-protected-resource",
  ])("ignores a challenge whose resource metadata points at a private host: %s", async (resource) => {
    const target = server();
    const client = new McpHttpClient({ server: target, fetcher: queuedFetcher([challenge(resource)]) });

    await expect(client.listTools()).rejects.toThrow();
    expect(target.pendingOAuthResourceUrl).toBeUndefined();
  });
});

describe("McpHttpClient OAuth detection without a challenge header (U7 #11)", () => {
  const WELL_KNOWN = "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";
  const bare401: WebHttpResponse = { status: 401, text: "Unauthorized", headers: {} };

  function fetcherFor(wellKnown: WebHttpResponse, urls: string[]): WebFetcher {
    return async (request) => {
      urls.push(request.url);
      return request.url.includes("/.well-known/oauth-protected-resource") ? wellKnown : bare401;
    };
  }

  it("flags OAuth when a bare 401 server publishes protected-resource metadata", async () => {
    const urls: string[] = [];
    const target = server({ authType: "none", authHeaderName: "" });
    const metadata: WebHttpResponse = {
      status: 200,
      text: JSON.stringify({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
      headers: {},
    };
    const client = new McpHttpClient({ server: target, fetcher: fetcherFor(metadata, urls) });

    await expect(client.listTools()).rejects.toThrow(/OAuth/i);
    expect(target.pendingOAuthResourceUrl).toBe(WELL_KNOWN);
    expect(target.authType).toBe("none");
  });

  it("keeps a plain HTTP 401 when the server publishes no OAuth metadata", async () => {
    const urls: string[] = [];
    const target = server({ authType: "none", authHeaderName: "" });
    const client = new McpHttpClient({ server: target, fetcher: fetcherFor({ status: 404, text: "", headers: {} }, urls) });

    await expect(client.listTools()).rejects.toThrow(/HTTP 401/);
    expect(target.pendingOAuthResourceUrl).toBeUndefined();
  });

  it("does not probe when the user already set a header or bearer credential", async () => {
    const urls: string[] = [];
    const target = server();
    const client = new McpHttpClient({ server: target, fetcher: fetcherFor({ status: 200, text: "{}", headers: {} }, urls) });

    await expect(client.listTools()).rejects.toThrow(/HTTP 401/);
    expect(urls.some((url) => url.includes("/.well-known/"))).toBe(false);
  });

  it("OWN-7: a header or bearer 401 with resource_metadata is a token problem, not an OAuth flow", async () => {
    for (const authType of ["header", "bearer"] as const) {
      const target = server({ authType, authHeaderName: authType === "header" ? "Authorization" : "", authHeaderValue: "token" });
      const client = new McpHttpClient({
        server: target,
        fetcher: queuedFetcher([{
          status: 401,
          text: "",
          headers: { "www-authenticate": 'Bearer resource_metadata="https://auth.example.com/.well-known/oauth-protected-resource"' },
        }]),
      });
      await expect(client.listTools()).rejects.toThrow(/rejected the (auth header|bearer token).*HTTP 401/i);
      expect(target.pendingOAuthResourceUrl).toBe("https://auth.example.com/.well-known/oauth-protected-resource");
    }
  });

  it("a header/bearer 401 with unusable resource_metadata does not promise an OAuth banner", async () => {
    const target = server({ authType: "bearer", authHeaderName: "", authHeaderValue: "token" });
    const client = new McpHttpClient({
      server: target,
      fetcher: queuedFetcher([{ status: 401, text: "", headers: { "www-authenticate": 'Bearer resource_metadata="http://auth.example.com/meta"' } }]),
    });
    let error: Error | undefined;
    try {
      await client.listTools();
    } catch (caught) {
      error = caught as Error;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toMatch(/rejected the bearer token \(HTTP 401\)/);
    expect(error?.message).not.toMatch(/banner/i);
    expect(target.pendingOAuthResourceUrl).toBeUndefined();
  });
});

describe("A11-M28 proactive refresh fallback", () => {
  it("sends the request with the still-valid token when refresh throws", async () => {
    const target = createMcpServerSettings({
      id: "oauth_mcp",
      name: "OAuth MCP",
      url: "https://oauth-mcp.example.com/mcp",
      authType: "oauth",
    });
    target.oauth.clientId = "client-1";
    target.oauth.tokenEndpoint = "https://auth.example.com/token";
    target.oauth.refreshToken = "refresh-old";
    target.oauth.accessToken = "access-old";
    target.oauth.expiresAt = Date.now() + 30_000;
    const seenAuth: Array<string | undefined> = [];
    const fetcher: WebFetcher = async (request) => {
      if (request.url === "https://auth.example.com/token") return { status: 200, text: "<html>bad gateway</html>", headers: {} };
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      const id = body.id ?? 0;
      if (body.method === "initialize") return jsonRpc(id, { protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") {
        seenAuth.push(request.headers?.Authorization);
        return jsonRpc(id, { content: [{ type: "text", text: "ok" }] });
      }
      return jsonRpc(id, {});
    };
    const client = new McpHttpClient({ server: target, fetcher });
    await expect(client.callTool("ping", {})).resolves.toMatchObject({ content: [{ type: "text", text: "ok" }] });
    expect(seenAuth).toContain("Bearer access-old");
  });
});

describe("shared handshake", () => {
  it("runs one initialize for parallel calls on a fresh client", async () => {
    const methods: string[] = [];
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      methods.push(body.method ?? "");
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (body.method === "initialize") return jsonRpc(body.id ?? 0, { protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      return jsonRpc(body.id ?? 0, { content: [{ type: "text", text: "ok" }] });
    };
    const client = new McpHttpClient({ server: server(), fetcher });

    const calls = Promise.all([client.callTool("a", {}), client.callTool("b", {})]);
    expect(client.phase).toBe("handshaking");
    await calls;
    expect(client.phase).toBe("ready");

    expect(methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(methods.filter((method) => method === "tools/call")).toHaveLength(2);
  });
});
