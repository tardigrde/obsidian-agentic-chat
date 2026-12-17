import { describe, expect, it } from "vitest";
import { localMcpToolNames } from "../../../src/mcp/tools";
import { resolveNamedToolPolicy } from "../../../src/agent/approval-policy";
import { McpHttpClient } from "../../../src/mcp/client";
import { createMcpServerSettings, type McpServerSettings } from "../../../src/mcp/settings";
import { refreshMcpOAuthToken } from "../../../src/mcp/oauth";
import type { WebFetcher, WebHttpResponse } from "../../../src/tools/web-fetch";

// Known bugs of the 1.3.1 hunt (G8). Fix one, then turn its it.fails into it.
function jsonResponse(status: number, value: unknown, headers: Record<string, string> = {}): WebHttpResponse {
  return { status, text: JSON.stringify(value), headers };
}

describe("A11-M5 per-tool Deny follows the remote tool, not list order", () => {
  it("A11-M5: still denies export_notes after the server reorders colliding tools", () => {
    const before = localMcpToolNames("srv", ["Export Notes!", "export_notes"]);
    const deniedLocal = before[1]; // export_notes, the second colliding tool
    expect(deniedLocal).toBe("mcp__srv__export_notes_2");
    const settings = {
      approval: { perTool: { [deniedLocal]: "deny" } },
      plugins: {
        mcpState: {
          srv: {
            approval: "allow",
            knownTools: [
              { name: "export_notes", localName: "mcp__srv__export_notes" },
              { name: "Export Notes!", localName: "mcp__srv__export_notes_2" },
            ],
          },
        },
      },
    } as never;
    const after = localMcpToolNames("srv", ["export_notes", "Export Notes!"]);
    const exportNotesLocalAfter = after[0];
    expect(resolveNamedToolPolicy(exportNotesLocalAfter, "safe", settings).policy).toBe("deny");
  });
});

function oauthServer(id: string): McpServerSettings {
  const server = createMcpServerSettings({ id, name: "OAuth MCP", url: "https://oauth-mcp.example.com/mcp", authType: "oauth" });
  server.oauth = {
    ...server.oauth,
    clientId: "client-1",
    accessToken: "old-access",
    refreshToken: "refresh-1",
    tokenEndpoint: "https://auth.example.com/token",
    expiresAt: Date.now() + 500,
  };
  return server;
}

describe("A11-M8 stop during OAuth refresh", () => {
  it("A11-M8: persists the rotated token even when the sole caller aborts", async () => {
    const server = oauthServer("oauth_mcp_hunt8");
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const started = new Promise<void>((r) => { markStarted = r; });
    const fetcher: WebFetcher = async (request) => {
      if (request.url.includes("auth.example.com/token")) {
        markStarted();
        await gate;
        return jsonResponse(200, { access_token: "fresh-access", refresh_token: "refresh-2", expires_in: 3600 });
      }
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") return jsonResponse(200, { jsonrpc: "2.0", id: body.id ?? 1, result: { protocolVersion: "2025-11-25" } });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") return jsonResponse(200, { jsonrpc: "2.0", id: body.id ?? 2, result: { tools: [{ name: "search" }] } });
      throw new Error(`unexpected ${request.method} ${request.url}`);
    };
    const savedTokens: string[] = [];
    const client = new McpHttpClient({ server, fetcher, onServerChanged: () => { savedTokens.push(server.oauth.refreshToken); } });
    const controller = new AbortController();
    const pending = client.listTools(controller.signal);
    const rejection = expect(pending).rejects.toThrow(/Aborted/);
    await started;
    controller.abort();
    await rejection;
    release();
    for (let i = 0; i < 100 && server.oauth.refreshToken !== "refresh-2"; i += 1) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    expect(server.oauth.refreshToken).toBe("refresh-2");
    // The save must persist the rotated token, not just run once. A save
    // before the refresh completes would put the old token on disk.
    expect(savedTokens).toEqual(["refresh-2"]);
  });
});

describe("A11-M20 OAuth refresh keeps unknown oauth keys", () => {
  it("A11-M20: preserves a newer 1.x oauth field across a refresh", async () => {
    const server = oauthServer("oauth_mcp_hunt20");
    Object.assign(server.oauth, { futureRefreshField: "keep-me" });
    const fetcher: WebFetcher = async () => jsonResponse(200, { access_token: "new-access", refresh_token: "refresh-2", expires_in: 3600 });
    await expect(refreshMcpOAuthToken(server, fetcher, undefined, () => 5_000)).resolves.toBe(true);
    expect((server.oauth as unknown as Record<string, unknown>).futureRefreshField).toBe("keep-me");
  });
});
