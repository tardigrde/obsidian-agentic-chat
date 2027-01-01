import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * A minimal MCP server over HTTP on a free loopback port: initialize, one tool
 * ("echo") in tools/list that answers tools/call with its text, and nothing else. Specs and scenarios that need a
 * real server to connect to share it.
 *
 * With `oauth: true` it is also its own authorization server, so a sign-in
 * runs end to end without a browser: `/mcp` answers 401 with a
 * `resource_metadata` challenge until it gets the current access token; the
 * well-known documents, `/register` and `/token` answer as a real server would
 * (code `stub-code`; refresh tokens rotate). `/authorize` is never called: the
 * scenario plays the browser itself. Every token request and every bearer the
 * MCP endpoint saw is kept for the scenario to check.
 */
export interface McpStubOptions {
  oauth?: boolean;
  /** Seconds an issued access token lives. 30 is inside the plugin's 60 s refresh margin, so the next request refreshes. */
  accessTtlSeconds?: number;
  /** The `resource_metadata` address in the 401 challenge. Default: the stub's own, which the plugin does not trust (it is not https). */
  challengeUrl?: string;
  /** Adds "create_ticket", a tool that the server marks as changing something. */
  ticketTool?: boolean;
}

export interface McpStubHandle {
  server: Server;
  url: string;
  /** The authorization code the token endpoint accepts. */
  code: string;
  /** Token requests in order: the grant, and the access token it issued. */
  grants: Array<{ grant: string; issued: string }>;
  /** The bearer on each MCP request, in order ("" when none). */
  bearers: string[];
  /** Every request the stub got: "METHOD /path". */
  requests: string[];
  /** The headers of each MCP request, in order. */
  headers: IncomingHttpHeaders[];
  /** The titles that "create_ticket" got. */
  tickets: string[];
}

export const MCP_STUB_CODE = "stub-code";

export function startMcpStub(options: McpStubOptions = {}): Promise<McpStubHandle> {
  const grants: McpStubHandle["grants"] = [];
  const bearers: string[] = [];
  const requests: string[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const tickets: string[] = [];
  let issued = 0;
  let accessToken = "";
  let refreshToken = "";
  let base = "";

  const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };

  const handleOAuth = (request: IncomingMessage, response: ServerResponse, path: string, body: string): boolean => {
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      json(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
      return true;
    }
    if (path.startsWith("/.well-known/oauth-authorization-server") || path.startsWith("/.well-known/openid-configuration")) {
      json(response, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
      });
      return true;
    }
    if (path === "/register" && request.method === "POST") {
      const metadata = JSON.parse(body || "{}") as { redirect_uris?: string[] };
      json(response, 201, { client_id: "stub-client", redirect_uris: metadata.redirect_uris ?? [], token_endpoint_auth_method: "none" });
      return true;
    }
    if (path === "/token" && request.method === "POST") {
      const form = new URLSearchParams(body);
      const grant = form.get("grant_type") ?? "";
      const valid =
        (grant === "authorization_code" && form.get("code") === MCP_STUB_CODE && Boolean(form.get("code_verifier"))) ||
        (grant === "refresh_token" && Boolean(refreshToken) && form.get("refresh_token") === refreshToken);
      if (!valid) {
        json(response, 400, { error: "invalid_grant" });
        return true;
      }
      issued += 1;
      accessToken = `access-${issued}`;
      refreshToken = `refresh-${issued}`;
      grants.push({ grant, issued: accessToken });
      json(response, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        refresh_token: refreshToken,
        expires_in: options.accessTtlSeconds ?? 3600,
      });
      return true;
    }
    return false;
  };

  const server = createServer((request, response) => {
    const path = (request.url ?? "").split("?")[0];
    requests.push(`${request.method} ${path}`);
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      if (options.oauth && handleOAuth(request, response, path, body)) return;
      headers.push(request.headers);
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      const bearer = /^Bearer (.+)$/i.exec(String(request.headers.authorization ?? ""))?.[1] ?? "";
      bearers.push(bearer);
      if (options.oauth && (!accessToken || bearer !== accessToken)) {
        json(response, 401, { error: "unauthorized" }, {
          "www-authenticate": `Bearer resource_metadata="${options.challengeUrl ?? `${base}/.well-known/oauth-protected-resource`}"`,
        });
        return;
      }
      let message: { id?: number | string; method?: string; params?: { name?: string; arguments?: { text?: unknown; title?: unknown } } };
      try {
        message = JSON.parse(body) as typeof message;
      } catch {
        response.writeHead(400);
        response.end();
        return;
      }
      if (message.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      const createsTicket = message.method === "tools/call" && message.params?.name === "create_ticket";
      if (createsTicket) tickets.push(String(message.params?.arguments?.title ?? ""));
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-11-25",
              serverInfo: { name: "e2e-mcp", version: "1.0.0" },
              capabilities: { tools: {} },
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "echo",
                    title: "Echo",
                    description: "Echo text back",
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  },
                  ...(options.ticketTool
                    ? [{ name: "create_ticket", title: "Create ticket", description: "Create a ticket", inputSchema: { type: "object", properties: { title: { type: "string" } } }, annotations: { readOnlyHint: false } }]
                    : []),
                ],
              }
            : message.method === "tools/call"
              ? { content: [{ type: "text", text: createsTicket ? `created T-${tickets.length}` : `echo: ${String(message.params?.arguments?.text ?? "")}` }] }
              : {};
      json(response, 200, { jsonrpc: "2.0", id: message.id, result });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("MCP stub did not bind");
      base = `http://127.0.0.1:${address.port}`;
      resolve({ server, url: `${base}/mcp`, code: MCP_STUB_CODE, grants, bearers, requests, headers, tickets });
    });
  });
}

/** Stop the stub and wait until its port is free. */
export function stopMcpStub(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}
