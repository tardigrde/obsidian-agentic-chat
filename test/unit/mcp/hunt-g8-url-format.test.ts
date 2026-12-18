import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { reconcileMovedMcpServers } from "../../../src/mcp/server-state";
import { resolveMcpServers } from "../../../src/plugins/loader";
import { createMcpServerSettings, type McpServerState } from "../../../src/mcp/settings";

// M18: a formatting-only mcp.json URL edit (host case, default port) is not a
// move to another server. The settings edit path compares normalized URLs
// (mcpCredentialResourceChanged); reconcile and runtime resolve must not clear
// sign-in for the same resource. A non-root trailing slash (/mcp -> /mcp/) is
// an endpoint move (owner O2, 2026-12-18; claim MCP-10).
describe("formatting-only MCP URL change (M18)", () => {
  function state(): McpServerState {
    return {
      id: "srv1",
      enabled: true,
      authType: "oauth",
      authHeaderValue: "secret",
      oauth: {
        accessToken: "tok",
        refreshToken: "ref",
        expiresAt: Date.now() + 3_600_000,
      },
      knownTools: [{ name: "get_time" }],
      approval: "allow",
      lastUrl: "https://mcp.example.com/mcp",
    } as unknown as McpServerState;
  }

  it("treats a non-root trailing slash as a move and clears auth and Allow", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const record = state();
    settings.plugins.mcpState = { srv1: record };

    reconcileMovedMcpServers(settings, [{ id: "srv1", url: "https://mcp.example.com/mcp/" }]);

    expect(record.oauth.accessToken).toBe("");
    expect(record.oauth.refreshToken).toBe("");
    expect(record.authHeaderValue).toBe("");
    expect(record.approval).toBe("ask");
  });

  it("A11-M18: keeps auth, tools, and approvals when only the URL formatting changed", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const record = state();
    settings.plugins.mcpState = { srv1: record };

    reconcileMovedMcpServers(settings, [{ id: "srv1", url: "https://MCP.example.com:443/mcp" }]);

    expect(record.oauth.accessToken).toBe("tok");
    expect(record.oauth.refreshToken).toBe("ref");
    expect(record.authHeaderValue).toBe("secret");
    expect(record.knownTools).toHaveLength(1);
    expect(record.approval).toBe("allow");
  });

  it("A11-M18: does not clear auth at runtime resolve for the same resource", () => {
    const record = state();
    const server = createMcpServerSettings({
      id: "srv1",
      name: "Docs",
      url: "https://MCP.example.com:443/mcp",
      source: "plugin",
    });

    const [resolved] = resolveMcpServers({ plugins: { mcpState: { srv1: record } } }, [server]);

    expect(resolved.oauth.accessToken).toBe("tok");
    expect(resolved.knownTools).toHaveLength(1);
  });
});
