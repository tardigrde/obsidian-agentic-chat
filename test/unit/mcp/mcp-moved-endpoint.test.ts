import { describe, expect, it } from "vitest";
import { createMcpServerSettings, createMcpServerState } from "../../../src/mcp/settings";
import { reconcileMovedMcpServers } from "../../../src/mcp/server-state";
import { resolveMcpServers } from "../../../src/plugins/loader";

describe("a moved MCP endpoint", () => {
  it("loses its server allow and its per-tool allows", () => {
    const settings = {
      plugins: { mcpState: { docs: createMcpServerState("docs", { approval: "allow", lastUrl: "https://a.example/mcp" }) } },
      approval: { perTool: { mcp__docs__search: "allow" as const } },
    };
    expect(reconcileMovedMcpServers(settings, [{ id: "docs", url: "https://b.example/mcp" }])).toBe(true);
    expect(settings.plugins.mcpState.docs.approval).toBe("ask");
    expect(settings.approval.perTool).toEqual({});
  });

  it("treats a query-only change as a move and clears auth, tools, and allows", () => {
    const record = createMcpServerState("docs", { approval: "allow", lastUrl: "https://mcp.example.com/mcp?tenant=a" });
    record.oauth = { ...record.oauth, accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 3_600_000 };
    record.authHeaderValue = "secret";
    record.knownTools = [{ name: "search", localName: "mcp__docs__search", title: "Search", readOnlyHint: false }];
    const settings = {
      plugins: { mcpState: { docs: record } },
      approval: { perTool: { mcp__docs__search: "allow" as const } },
    };
    expect(reconcileMovedMcpServers(settings, [{ id: "docs", url: "https://mcp.example.com/mcp?tenant=b" }])).toBe(true);
    expect(record.approval).toBe("ask");
    expect(record.oauth.accessToken).toBe("");
    expect(record.oauth.refreshToken).toBe("");
    expect(record.authHeaderValue).toBe("");
    expect(record.knownTools).toEqual([]);
    expect(settings.approval.perTool).toEqual({});
  });

  it("keeps auth and allows when the query is unchanged", () => {
    const record = createMcpServerState("docs", { approval: "allow", lastUrl: "https://mcp.example.com/mcp?tenant=a" });
    record.oauth = { ...record.oauth, accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 3_600_000 };
    const settings = {
      plugins: { mcpState: { docs: record } },
      approval: { perTool: { mcp__docs__search: "allow" as const } },
    };
    reconcileMovedMcpServers(settings, [{ id: "docs", url: "https://MCP.example.com:443/mcp/?tenant=a" }]);
    expect(record.approval).toBe("allow");
    expect(record.oauth.accessToken).toBe("tok");
    expect(settings.approval.perTool).toEqual({ mcp__docs__search: "allow" });
  });

  it("treats a placeholder lastUrl as a move when the server gets a real URL", () => {
    // "https://" is a half-typed URL. The settings editor keeps auth while it is
    // there, but a persisted Allow must not move to the real endpoint.
    const record = createMcpServerState("docs", { approval: "allow", lastUrl: "https://" });
    const settings = {
      plugins: { mcpState: { docs: record } },
      approval: { perTool: { mcp__docs__search: "allow" as const } },
    };
    expect(reconcileMovedMcpServers(settings, [{ id: "docs", url: "https://mcp.example.com/mcp" }])).toBe(true);
    expect(record.approval).toBe("ask");
    expect(settings.approval.perTool).toEqual({});
  });

  it("resolveMcpServers treats a persisted placeholder lastUrl as a move too", () => {
    const record = createMcpServerState("docs", { approval: "allow", lastUrl: "https://" });
    record.oauth = { ...record.oauth, accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 3_600_000 };
    record.authHeaderValue = "secret";
    const derived = createMcpServerSettings({
      id: "docs",
      name: "Docs",
      url: "https://mcp.example.com/mcp",
      authType: "oauth",
    });
    const [server] = resolveMcpServers({ plugins: { mcpState: { docs: record } } }, [derived]);
    expect(server.oauth.accessToken).toBe("");
    expect(server.approval).toBe("ask");
  });
});
