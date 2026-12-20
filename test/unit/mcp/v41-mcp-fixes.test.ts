import { describe, expect, it, vi } from "vitest";
import { McpHttpClient } from "../../../src/mcp/client";
import { authenticateMcpServer, type McpOAuthCallbackReceiver } from "../../../src/mcp/oauth";
import { createMcpServerSettings } from "../../../src/mcp/settings";
import { composeAgentSystemPrompt, EMPTY_AGENT_RUNTIME_RESOURCES } from "../../../src/agent/runtime-resources";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import type { WebFetcher } from "../../../src/tools/web-fetch";

function oauthServer() {
  return createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp", authType: "oauth" });
}

describe("MCP fixes (v4.1)", () => {
  it("Stop during an OAuth refresh stays a Stop, not an authentication error", async () => {
    const server = oauthServer();
    server.oauth = { ...server.oauth, clientId: "c", accessToken: "old", refreshToken: "r", tokenEndpoint: "https://auth.example.com/token", expiresAt: Date.now() + 3_600_000 };
    const stop = new AbortController();
    const fetcher: WebFetcher = async (request) => {
      if (request.url === "https://auth.example.com/token") {
        stop.abort();
        return await new Promise<never>(() => undefined);
      }
      return { status: 401, text: "Unauthorized", headers: {} };
    };
    const client = new McpHttpClient({ server, fetcher });
    const error = await client.listTools(stop.signal).then(() => null, (caught: unknown) => caught);
    expect(String(error)).toMatch(/abort/i);
    expect(String(error)).not.toMatch(/requires OAuth/);
  });

  it("an unload ends a waiting sign-in and closes the callback port", async () => {
    const server = oauthServer();
    server.oauth.clientId = "manual-client";
    const close = vi.fn();
    const unloading = new AbortController();
    const receiver: McpOAuthCallbackReceiver = {
      redirectUri: "http://localhost:1/oauth/callback",
      waitForCallback: () => {
        unloading.abort();
        return new Promise<never>(() => undefined);
      },
      close,
    };
    const fetcher: WebFetcher = async (request) => {
      if (request.url === server.url) return { status: 401, text: "", headers: {} };
      if (request.url.includes("oauth-protected-resource")) {
        return { status: 200, text: JSON.stringify({ resource: server.url, authorization_servers: ["https://auth.example.com"] }), headers: {} };
      }
      return {
        status: 200,
        text: JSON.stringify({
          issuer: "https://auth.example.com",
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          code_challenge_methods_supported: ["S256"],
        }),
        headers: {},
      };
    };
    // A sentinel makes "still waiting" an assertion failure, not a test timeout.
    const outcome = await Promise.race([
      authenticateMcpServer(server, fetcher, { callbackReceiver: receiver, openUrl: () => undefined, signal: unloading.signal }).then(
        () => "resolved",
        (error: unknown) => String(error),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 500)),
    ]);
    expect(outcome).toMatch(/Aborted/);
    expect(close).toHaveBeenCalled();
  });

  it("tells the model when a server's tool discovery failed", () => {
    const resources = {
      ...EMPTY_AGENT_RUNTIME_RESOURCES,
      mcpDiagnostics: [{ serverId: "docs", serverName: "Docs MCP", status: "error", toolCount: 0, toolNames: [] } as never],
    };
    expect(composeAgentSystemPrompt(DEFAULT_SETTINGS, resources, "")).toMatch(/Docs MCP.*did not answer/);
    expect(composeAgentSystemPrompt(DEFAULT_SETTINGS, EMPTY_AGENT_RUNTIME_RESOURCES, "")).not.toMatch(/did not answer/);
  });
});
