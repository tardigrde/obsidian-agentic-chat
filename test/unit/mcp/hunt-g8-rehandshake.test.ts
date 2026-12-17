import { describe, expect, it } from "vitest";
import { McpHttpClient } from "../../../src/mcp/client";
import { createMcpServerSettings, type McpServerSettings } from "../../../src/mcp/settings";
import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../../../src/tools/web-fetch";

function server(): McpServerSettings {
  const s = createMcpServerSettings({
    id: "docs",
    name: "Docs MCP",
    url: "https://mcp.example.com/mcp",
    authType: "header",
    authHeaderName: "X-API-Key",
  });
  s.authHeaderValue = "secret";
  return s;
}
function rpc(id: number, result: unknown, headers: Record<string, string> = {}): WebHttpResponse {
  return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result }), headers };
}
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("M7: parallel retry after session expiry shares one handshake", () => {
  it("retries with the session actually sent, not the pre-await snapshot", async () => {
    let sessionCounter = 0;
    let currentSession = "";
    const fetcher: WebFetcher = async (request: WebHttpRequest) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      const id = body.id ?? 0;
      if (body.method === "initialize") {
        sessionCounter += 1;
        currentSession = `s${sessionCounter}`;
        return rpc(id, { protocolVersion: "2025-11-25" }, { "mcp-session-id": currentSession });
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") {
        if (request.headers?.["MCP-Session-Id"] !== currentSession) {
          return { status: 404, text: "session expired", headers: {} };
        }
        return rpc(id, { content: [{ type: "text", text: "ok" }] });
      }
      return rpc(id, {});
    };
    const client = new McpHttpClient({ server: server(), fetcher });
    await client.callTool("warm", {});
    const internals = client as unknown as {
      sessionId?: string;
      phaseValue: string;
      headers: (signal?: AbortSignal) => Promise<Record<string, string>>;
    };
    internals.sessionId = "snapshot-before";
    const originalHeaders = internals.headers.bind(client);
    let drift = true;
    internals.headers = async (signal?: AbortSignal) => {
      if (drift) {
        drift = false;
        internals.sessionId = "sent-drifted";
      }
      return originalHeaders(signal);
    };

    await expect(client.callTool("after-drift", {})).resolves.toMatchObject({
      content: [{ type: "text", text: "ok" }],
    });
    expect(sessionCounter).toBe(2);
  });


  it("A11-M7: re-initializes once for two parallel calls on an expired session", async () => {
    let sessionCounter = 0;
    let currentSession = "";
    let initializeCount = 0;
    const fetcher: WebFetcher = async (request: WebHttpRequest) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      const id = body.id ?? 0;
      if (body.method === "initialize") {
        initializeCount += 1;
        await delay(2);
        sessionCounter += 1;
        currentSession = `s${sessionCounter}`;
        return rpc(id, { protocolVersion: "2025-11-25" }, { "mcp-session-id": currentSession });
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") {
        await delay(2);
        // Stateful server: only the latest session is valid.
        if (request.headers?.["MCP-Session-Id"] !== currentSession) {
          return { status: 404, text: "session expired", headers: {} };
        }
        return rpc(id, { content: [{ type: "text", text: "ok" }] });
      }
      return rpc(id, {});
    };
    const client = new McpHttpClient({ server: server(), fetcher });
    await client.callTool("warm", {});
    const afterWarm = initializeCount;
    // Server-side session expires; the client still holds the old id.
    currentSession = "expired-server-side";

    const settled = await Promise.allSettled([client.callTool("a", {}), client.callTool("b", {})]);

    // Client code promises parallel calls share one handshake
    // (client.ts ensureInitialized comment). The retry paths must do the same.
    expect(initializeCount - afterWarm).toBe(1);
    expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  });
});
